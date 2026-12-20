// Contract bindings for PassPay: ABI loading, viem contract instances, thin read
// and write helpers, and event decoding.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// ABIs come from protocol/contracts/artifacts/abi.json ({Name: abi}), written by
// `npm run protocol:build`. In node, loadArtifacts() reads that file lazily. In
// the browser, import the JSON yourself and pass it as `abis` (or call setAbis).
// Function and event names below are frozen by PassTypes.sol and the Contracts
// spec section of protocol/SPEC.md; U2 to U4 implement them.
import { decodeEventLog, getAddress, getContract } from "viem";

/** network.contracts key -> contract name in abi.json. */
export const CONTRACT_NAMES = Object.freeze({
  escrow: "PassEscrow",
  registry: "BondRegistry",
  panel: "VerifierPanel",
  ledger: "ReputationLedger",
  sink: "RelaySink",
  grants: "HiringGrants",
});

/** State-changing functions per contract (Contracts spec). */
export const WRITE_FUNCTIONS = Object.freeze({
  escrow: [
    "postJob", "tallyBaseline", "submit", "sealKey", "shareTests", "tally", "appeal", "tallyAppeal",
    "claim", "reopenUnclaimed", "finalizeFail", "requestCancel", "finalizeCancel", "refundExpired",
    "revealHiddenTests", "forfeitTestsBond", "withdraw", "withdrawToRelay", "advanceScan",
  ],
  registry: [
    "register", "addStake", "requestUnbond", "withdrawUnbonded", "setKey", "setMeta", "refreshLink", "withdraw",
  ],
  panel: ["draw", "reanchor", "abandon", "commitVote", "revealVote"],
  ledger: [],
  sink: ["setSplit", "route"],
  grants: ["openGrant", "topUp", "revoke", "postJob", "withdraw"],
});

/** View functions per contract (Contracts spec and PassTypes interfaces). */
export const READ_FUNCTIONS = Object.freeze({
  escrow: ["job", "sub", "subsOf", "capOf", "owed", "registry", "panel", "ledger"],
  registry: [
    "asset", "stakeOf", "freeStake", "isVerifier", "isProvider", "encKey", "operatorOf", "relayAgentOf",
    "verifierCount", "verifierAt", "owed", "escrow", "panel",
  ],
  panel: ["roundInfo", "vote", "registry", "escrow", "ledger"],
  ledger: ["provider", "buyer", "verifier", "earned", "escrow", "panel"],
  sink: [],
  grants: [],
});

/** Events per contract (Contracts spec). */
export const EVENTS = Object.freeze({
  escrow: [
    "JobPosted", "BaselineTallied", "Submitted", "KeySealed", "TestsShared", "Tallied", "Appealed",
    "AppealTallied", "Completed", "Lapsed", "FailFinal", "CancelRequested", "Cancelled", "Expired",
    "HiddenTestsRevealed", "TestsBondForfeited", "Credited", "Withdrawn", "RouteFailed",
  ],
  registry: [
    "Registered", "Staked", "UnbondRequested", "Unbonded", "Locked", "Unlocked", "Slashed", "LinkCleared",
    "KeySet", "MetaSet", "Withdrawn",
  ],
  panel: [
    "RoundOpened", "DrawSnapshot", "Drawn", "Reanchored", "NoPool", "VoteCommitted", "VoteRevealed", "Resolved",
    "ValidationRequested", "ValidationResponded",
  ],
  ledger: ["ProviderOutcome", "BuyerOutcome", "VerifierOutcome"],
  sink: ["SplitSet", "Routed"],
  grants: ["GrantOpened", "GrantToppedUp", "GrantRevoked", "GrantJobPosted"],
});

/** Thrown when ABIs are missing or a contract lacks an expected member. */
export class AbiError extends Error {
  constructor(message) {
    super(message);
    this.name = "AbiError";
  }
}

let cachedAbis = null;

/** Provide ABIs directly (browser, or tests with locally compiled contracts). */
export function setAbis(abis) {
  cachedAbis = abis;
}

/** Default node path of abi.json relative to this file. */
export function defaultArtifactsDir() {
  return new URL("../contracts/artifacts/", import.meta.url);
}

/**
 * Read `<dir>/abi.json` (node only). Cached after the first successful read
 * when `dir` is omitted.
 * @param {string|URL} [dir]
 * @returns {Promise<Record<string, any[]>>}
 */
export async function loadArtifacts(dir) {
  if (!dir && cachedAbis) return cachedAbis;
  const fs = await import("node:fs/promises");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const base = dir ? (dir instanceof URL ? dir : pathToFileURL(String(dir).replace(/\/?$/, "/"))) : defaultArtifactsDir();
  const file = new URL("abi.json", base);
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT")
      throw new AbiError(
        `PassPay ABIs not found at ${fileURLToPath(file)}. Run \`npm run protocol:build\` first ` +
          "(or pass { abis } / setAbis() in the browser).",
      );
    throw e;
  }
  const abis = JSON.parse(text);
  if (!dir) cachedAbis = abis;
  return abis;
}

function abiFor(abis, role) {
  const name = CONTRACT_NAMES[role] ?? role;
  const abi = abis?.[name];
  if (!Array.isArray(abi))
    throw new AbiError(`abi.json has no ${name}; has its build unit landed? (npm run protocol:build)`);
  return abi;
}

/**
 * Names in `expected` that the ABI lacks, by kind. Used by tests and to give
 * clear errors before sending a transaction.
 */
export function missingMembers(abi, { functions = [], events = [] } = {}) {
  const fns = new Set(abi.filter((x) => x.type === "function").map((x) => x.name));
  const evs = new Set(abi.filter((x) => x.type === "event").map((x) => x.name));
  return {
    functions: functions.filter((f) => !fns.has(f)),
    events: events.filter((e) => !evs.has(e)),
  };
}

/** Check every present protocol ABI against the frozen names. Returns problems per contract. */
export function checkAbiNames(abis) {
  const out = {};
  for (const [role, name] of Object.entries(CONTRACT_NAMES)) {
    if (!Array.isArray(abis[name])) continue;
    const m = missingMembers(abis[name], {
      functions: [...WRITE_FUNCTIONS[role], ...READ_FUNCTIONS[role]],
      events: EVENTS[role],
    });
    if (m.functions.length || m.events.length) out[name] = m;
  }
  return out;
}

/**
 * Bind the deployed contracts named in `network.contracts`.
 * @param {{ publicClient: any, walletClient?: any, network: { contracts: Record<string,string> }, abis?: Record<string, any[]> }} o
 */
export async function getContracts({ publicClient, walletClient, network, abis }) {
  const all = abis ?? (await loadArtifacts());
  const contracts = {};
  for (const [role, address] of Object.entries(network.contracts ?? {})) {
    if (!address || /^0x0{40}$/i.test(address)) continue;
    const abi = abiFor(all, role);
    contracts[role] = getContract({
      address: getAddress(address),
      abi,
      client: walletClient ? { public: publicClient, wallet: walletClient } : publicClient,
    });
  }

  function target(role, fn, kind) {
    const c = contracts[role];
    if (!c) throw new AbiError(`network has no ${role} contract`);
    const entry = c.abi.find((x) => x.type === "function" && x.name === fn);
    if (!entry) throw new AbiError(`${CONTRACT_NAMES[role] ?? role} ABI has no function ${fn}`);
    if (kind === "read" && !["view", "pure"].includes(entry.stateMutability))
      throw new AbiError(`${fn} is not a view function`);
    return c;
  }

  /** Read a view function. */
  async function read(role, functionName, args = []) {
    const c = target(role, functionName, "read");
    return publicClient.readContract({ address: c.address, abi: c.abi, functionName, args });
  }

  /**
   * Simulate, send and wait. Throws the decoded revert on failure.
   * @returns {Promise<{ hash: string, receipt: any, result: any, events: any[] }>}
   */
  async function send(role, functionName, args = [], { value, account, gas } = {}) {
    if (!walletClient) throw new Error("send needs a walletClient");
    const c = target(role, functionName, "write");
    const acct = account ?? walletClient.account;
    const { request, result } = await publicClient.simulateContract({
      address: c.address,
      abi: c.abi,
      functionName,
      args,
      account: acct,
      ...(value !== undefined ? { value: BigInt(value) } : {}),
      ...(gas !== undefined ? { gas } : {}),
    });
    const hash = await walletClient.writeContract(request);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted (${hash})`);
    return { hash, receipt, result, events: decodeLogs(receipt.logs, all) };
  }

  /** Per-contract helpers: contracts.escrow.postJob(params, {value}) etc. */
  const helpers = {};
  for (const role of Object.keys(contracts)) {
    const h = {};
    for (const fn of WRITE_FUNCTIONS[role] ?? []) h[fn] = (...a) => send(role, fn, ...splitOpts(a));
    for (const fn of READ_FUNCTIONS[role] ?? []) h[`get_${fn}`] = (...a) => read(role, fn, a);
    helpers[role] = h;
  }

  return { contracts, abis: all, read, send, helpers, decode: (logs) => decodeLogs(logs, all) };
}

// Trailing plain object with value/account/gas is treated as tx options.
function splitOpts(a) {
  const last = a[a.length - 1];
  if (
    a.length &&
    last &&
    typeof last === "object" &&
    !Array.isArray(last) &&
    Object.keys(last).every((k) => k === "value" || k === "account" || k === "gas") &&
    Object.keys(last).length > 0
  )
    return [a.slice(0, -1), last];
  return [a, {}];
}

/**
 * Every event ABI entry across the protocol contracts in `abis` (deduplicated by
 * signature), for decoding mixed logs.
 */
export function protocolEventAbi(abis) {
  const seen = new Set();
  const out = [];
  for (const name of [...Object.values(CONTRACT_NAMES), ...Object.keys(abis ?? {})]) {
    for (const x of abis?.[name] ?? []) {
      if (x.type !== "event") continue;
      const sig = `${x.name}(${x.inputs.map((i) => `${i.type}${i.indexed ? " indexed" : ""}`).join(",")})`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(x);
    }
  }
  return out;
}

/**
 * Decode raw logs with the given ABI (or ABI map); unknown logs are skipped.
 * @param {any[]} logs
 * @param {any[]|Record<string, any[]>} abiOrMap
 */
export function decodeLogs(logs, abiOrMap) {
  const abi = Array.isArray(abiOrMap) ? abiOrMap : protocolEventAbi(abiOrMap);
  const out = [];
  for (const log of logs) {
    try {
      const { eventName, args } = decodeEventLog({ abi, data: log.data, topics: log.topics });
      out.push({
        eventName,
        args,
        address: log.address,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        logIndex: log.logIndex,
        transactionHash: log.transactionHash,
      });
    } catch {
      /* not one of ours */
    }
  }
  return out;
}

/** The first decoded event called `name` in a receipt (or undefined). */
export function parseEvent(receiptOrLogs, name, abiOrMap) {
  const logs = Array.isArray(receiptOrLogs) ? receiptOrLogs : receiptOrLogs.logs;
  const decoded = logs[0]?.eventName ? logs : decodeLogs(logs, abiOrMap);
  return decoded.find((e) => e.eventName === name);
}

/** Every decoded event called `name`. */
export function parseEvents(receiptOrLogs, name, abiOrMap) {
  const logs = Array.isArray(receiptOrLogs) ? receiptOrLogs : receiptOrLogs.logs;
  const decoded = logs[0]?.eventName ? logs : decodeLogs(logs, abiOrMap);
  return decoded.filter((e) => e.eventName === name);
}

/**
 * draw() arguments for a round from already decoded events: the round's
 * latest DrawSnapshot (emitted by openRound and by every reanchor). The panel
 * checks the snapshot's hash, so only the exact emitted arrays are accepted.
 * @param {{ eventName: string, args: any }[]} events
 * @param {bigint|number|string} roundId
 * @returns {[bigint, string[], bigint[], string[]] | null}
 */
export function drawArgsFromEvents(events, roundId) {
  const id = BigInt(roundId);
  let last = null;
  for (const e of events) if (e.eventName === "DrawSnapshot" && BigInt(e.args.roundId) === id) last = e.args;
  return last ? [id, [...last.addrs], [...last.free].map(BigInt), [...last.ops]] : null;
}

/**
 * draw() arguments for a round, read from the chain.
 * @param {any} publicClient viem public client
 * @param {{ address: string, abi: any[] }} panel
 * @param {bigint|number|string} roundId
 * @param {{ fromBlock?: bigint }} [o]
 */
export async function drawArgs(publicClient, panel, roundId, { fromBlock = 0n } = {}) {
  const logs = await publicClient.getContractEvents({
    address: panel.address,
    abi: panel.abi,
    eventName: "DrawSnapshot",
    args: { roundId: BigInt(roundId) },
    fromBlock,
    toBlock: "latest",
  });
  const out = drawArgsFromEvents(logs.map((l) => ({ eventName: "DrawSnapshot", args: l.args })), roundId);
  if (!out) throw new Error(`no DrawSnapshot event for round ${roundId}`);
  return out;
}

/** Terminal submission statuses (Claimed, Lapsed, FailedFinal, Inconclusive). */
const TERMINAL_SUB_CODES = new Set([6, 7, 8, 9]);

/**
 * The claim window of a submission as PassEscrow computes it: the head of the
 * job's claim-priority queue (the first non-terminal submission, found by
 * walking from the stored scan pointer) and
 * claimBy = max(claimDeadline, scanAt' + windows.claim), where scanAt' folds
 * the terminal times of the submissions the walk passes. claim needs
 * isHead && now <= claimBy; reopenUnclaimed on an open job needs
 * isHead && now > claimBy. `behind` is how many terminal submissions the
 * stored pointer still has to pass (advanceScan can save that walk).
 * @param {any} publicClient
 * @param {{ address: string, abi: any[] }} escrow
 * @param {bigint|number} subId
 * @returns {Promise<{ head: bigint|null, isHead: boolean, claimBy: bigint, behind: number, jobId: bigint }>}
 */
export async function claimWindow(publicClient, escrow, subId) {
  const read = (functionName, args) => publicClient.readContract({ address: escrow.address, abi: escrow.abi, functionName, args });
  const s = await read("sub", [BigInt(subId)]);
  const j = await read("job", [s.jobId]);
  const ids = await read("subsOf", [s.jobId]);
  let i = Number(j.scan);
  let at = BigInt(j.scanAt);
  for (; i < ids.length; i++) {
    const x = await read("sub", [ids[i]]);
    if (!TERMINAL_SUB_CODES.has(Number(x.status))) break;
    if (BigInt(x.doneAt) > at) at = BigInt(x.doneAt);
  }
  const head = i < ids.length ? BigInt(ids[i]) : null;
  const a = BigInt(s.claimDeadline);
  const b = at + BigInt(j.w.claim);
  return { head, isHead: head === BigInt(subId), claimBy: a > b ? a : b, behind: i - Number(j.scan), jobId: BigInt(s.jobId) };
}
