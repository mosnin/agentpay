// PassPay deployment with nonce-predicted, immutable wiring.
// UNAUDITED. LOCAL ANVIL ONLY in this phase: the CLI refuses any chain other
// than 31337 and never broadcasts to a public network.
//
// Order (spec, contracts spec, DEPLOYMENT):
//   [RelaySink at nonce n-1 if enabled], BondRegistry (n), VerifierPanel (n+1),
//   ReputationLedger (n+2), PassEscrow (n+3), [HiringGrants after the escrow].
// Every cross-contract address is computed up front with getContractAddress,
// passed into constructors, then asserted through public getters
// (registry.escrow/panel, panel.registry/escrow/ledger, ledger.escrow/panel,
// escrow.registry/panel/ledger).
//
// Library use:
//   import { deployProtocol } from "./deploy.mjs";
//   const d = await deployProtocol({ publicClient, walletClient, asset, params });
// CLI use (local anvil):
//   node protocol/scripts/deploy.mjs [--rpc http://127.0.0.1:8545] [--key-env DEPLOYER_KEY]
//     [--asset 0x..] [--relay 0x.. --inference 0x.. --sink] [--grants] [--param name=value ...] [--no-write]
// Keys are read only from the env var named by --key-env, never from argv.
// Without --key-env the node's first unlocked account (anvil) deploys.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  getContractAddress,
  http,
  keccak256,
  parseAbi,
} from "viem";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ZERO = "0x0000000000000000000000000000000000000000";
export const LOCAL_CHAIN_ID = 31337;

/** Testnet defaults (spec, protocol lifecycle PARAMETERS). Amounts are in asset base units. */
export const DEFAULT_PARAMS = Object.freeze({
  minVerifierStake: 10n ** 16n,
  minProviderStake: 10n ** 16n,
  maxVerifiers: 128n,
  minPool: 5n,
  drawTimeout: 86_400n,
  capMultiplier: 5n,
  earnedCapBps: 5000n,
  minLock: 10n ** 15n,
  maxLiveSubs: 8,
});

export const CORE = ["BondRegistry", "VerifierPanel", "ReputationLedger", "PassEscrow"];

export class MissingArtifactsError extends Error {
  constructor(names, dir) {
    super(
      `deploy.mjs: cannot deploy yet, missing artifact(s) ${names.join(", ")} in ${dir}. ` +
        "These contracts belong to build units that have not landed (U2: PassEscrow, ReputationLedger; " +
        "U3: BondRegistry, VerifierPanel; U4: RelaySink, HiringGrants). Run `npm run protocol:build` after they land.",
    );
    this.name = "MissingArtifactsError";
    this.missing = names;
  }
}

const WIRING_ABI = parseAbi([
  "function escrow() view returns (address)",
  "function panel() view returns (address)",
  "function registry() view returns (address)",
  "function ledger() view returns (address)",
]);

/** Expected getter values for every wiring edge. */
export const WIRING = [
  ["registry", "escrow", "escrow"],
  ["registry", "panel", "panel"],
  ["panel", "registry", "registry"],
  ["panel", "escrow", "escrow"],
  ["panel", "ledger", "ledger"],
  ["ledger", "escrow", "escrow"],
  ["ledger", "panel", "panel"],
  ["escrow", "registry", "registry"],
  ["escrow", "panel", "panel"],
  ["escrow", "ledger", "ledger"],
];

/**
 * Predict deployment addresses from the deployer's next nonce.
 * @param {{ deployer: string, nonce: number, sink?: boolean, grants?: boolean }} q
 */
export function planDeployment({ deployer, nonce, sink = false, grants = false }) {
  const at = (n) => getContractAddress({ from: getAddress(deployer), nonce: BigInt(n) });
  const base = nonce + (sink ? 1 : 0);
  const plan = {
    registry: at(base),
    panel: at(base + 1),
    ledger: at(base + 2),
    escrow: at(base + 3),
  };
  if (sink) plan.sink = at(nonce);
  if (grants) plan.grants = at(base + 4);
  return plan;
}

/** Default artifact loader: protocol/contracts/artifacts/<Name>.json, or null when missing. */
export function fileArtifacts(dir = path.join(repoRoot, "protocol/contracts/artifacts")) {
  const loader = (name) => {
    const f = path.join(dir, `${name}.json`);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
  };
  loader.dir = dir;
  return loader;
}

/**
 * Read every wiring getter and return the mismatches (empty when wired correctly).
 * @param {*} publicClient
 * @param {{ registry: string, panel: string, ledger: string, escrow: string }} addrs
 */
export async function checkWiring(publicClient, addrs) {
  const problems = [];
  for (const [holder, getter, expected] of WIRING) {
    let got;
    try {
      got = await publicClient.readContract({ address: addrs[holder], abi: WIRING_ABI, functionName: getter });
    } catch (e) {
      problems.push(`${holder}.${getter}() unreadable: ${e.shortMessage || e.message}`);
      continue;
    }
    if (getAddress(got) !== getAddress(addrs[expected]))
      problems.push(`${holder}.${getter}() is ${got}, expected ${expected} ${addrs[expected]}`);
  }
  return problems;
}

export async function assertWiring(publicClient, addrs) {
  const problems = await checkWiring(publicClient, addrs);
  if (problems.length) throw new Error(`deploy.mjs: wiring mismatch:\n  ${problems.join("\n  ")}`);
}

// U2: escrow and ledger configuration checks (beyond the address wiring).
const ESCROW_CONFIG_ABI = parseAbi([
  "function asset() view returns (address)",
  "function relaySink() view returns (address)",
  "function capMultiplier() view returns (uint256)",
  "function earnedCapBps() view returns (uint256)",
  "function minLock() view returns (uint256)",
  "function maxLiveSubs() view returns (uint8)",
]);

/**
 * Read the PassEscrow immutables and return mismatches against the intended
 * configuration (empty when correct). The ledger's two writers are covered by
 * the WIRING edges ledger.escrow and ledger.panel.
 * @param {*} publicClient
 * @param {string} escrow
 * @param {{ asset: string, sink?: string, params: typeof DEFAULT_PARAMS }} want
 */
export async function checkEscrowConfig(publicClient, escrow, { asset, sink = ZERO, params }) {
  const want = {
    asset: getAddress(asset),
    relaySink: getAddress(sink),
    capMultiplier: BigInt(params.capMultiplier),
    earnedCapBps: BigInt(params.earnedCapBps),
    minLock: BigInt(params.minLock),
    maxLiveSubs: BigInt(params.maxLiveSubs),
  };
  const problems = [];
  for (const [fn, expected] of Object.entries(want)) {
    let got = await publicClient.readContract({ address: escrow, abi: ESCROW_CONFIG_ABI, functionName: fn });
    if (typeof expected === "string") got = getAddress(got);
    else got = BigInt(got);
    if (got !== expected) problems.push(`escrow.${fn}() is ${got}, expected ${expected}`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Registry and panel section (U3).
// BondRegistry(asset, escrow, panel, relay, minVerifierStake, minProviderStake, maxVerifiers)
// VerifierPanel(registry, escrow, ledger, minPool, drawTimeout)
// ---------------------------------------------------------------------------

/** BondRegistry caps the active verifier list (draw gas bound). */
export const MAX_VERIFIERS_CAP = 128n;

/** Throws on registry or panel parameters the contracts would reject. */
export function validateVerificationParams(params) {
  const p = { ...DEFAULT_PARAMS, ...(params || {}) };
  const big = (k) => BigInt(p[k]);
  const problems = [];
  if (big("maxVerifiers") < 1n || big("maxVerifiers") > MAX_VERIFIERS_CAP)
    problems.push(`maxVerifiers must be in [1, ${MAX_VERIFIERS_CAP}], got ${p.maxVerifiers}`);
  if (big("minVerifierStake") <= 0n) problems.push("minVerifierStake must be > 0");
  if (big("minProviderStake") < 0n) problems.push("minProviderStake must be >= 0");
  if (big("minPool") < 1n) problems.push("minPool must be >= 1");
  if (big("minPool") > big("maxVerifiers")) problems.push("minPool must be <= maxVerifiers, or no round could ever draw");
  if (big("drawTimeout") <= 0n || big("drawTimeout") >= 2n ** 64n) problems.push("drawTimeout must fit in uint64 and be > 0");
  if (problems.length) throw new Error(`deploy.mjs: bad verification params:\n  ${problems.join("\n  ")}`);
  return p;
}

const VERIFICATION_ABI = parseAbi([
  "function asset() view returns (address)",
  "function relay() view returns (address)",
  "function minVerifierStake() view returns (uint256)",
  "function minProviderStake() view returns (uint256)",
  "function maxVerifiers() view returns (uint256)",
  "function minPool() view returns (uint256)",
  "function drawTimeout() view returns (uint64)",
]);

/**
 * Read the registry and panel configuration getters and return mismatches
 * against the requested deployment (empty when everything matches).
 * @param {*} publicClient
 * @param {{ registry: string, panel: string }} addrs
 * @param {{ asset?: string, relay?: string, params?: object }} expected
 */
export async function checkVerificationConfig(publicClient, addrs, { asset = ZERO, relay = ZERO, params } = {}) {
  const p = { ...DEFAULT_PARAMS, ...(params || {}) };
  const want = [
    ["registry", "asset", getAddress(asset)],
    ["registry", "relay", getAddress(relay)],
    ["registry", "minVerifierStake", BigInt(p.minVerifierStake)],
    ["registry", "minProviderStake", BigInt(p.minProviderStake)],
    ["registry", "maxVerifiers", BigInt(p.maxVerifiers)],
    ["panel", "minPool", BigInt(p.minPool)],
    ["panel", "drawTimeout", BigInt(p.drawTimeout)],
  ];
  const problems = [];
  for (const [holder, fn, expected] of want) {
    let got;
    try {
      got = await publicClient.readContract({ address: addrs[holder], abi: VERIFICATION_ABI, functionName: fn });
    } catch (e) {
      problems.push(`${holder}.${fn}() unreadable: ${e.shortMessage || e.message}`);
      continue;
    }
    const same = typeof expected === "string" ? getAddress(got) === expected : BigInt(got) === expected;
    if (!same) problems.push(`${holder}.${fn}() is ${got}, expected ${expected}`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Relay section (U4): RelaySink(relay, inference) and HiringGrants(escrow, relay).
// ---------------------------------------------------------------------------
const RELAY_CONFIG_ABI = parseAbi([
  "function relay() view returns (address)",
  "function inference() view returns (address)",
  "function escrow() view returns (address)",
]);

/**
 * Read the RelaySink and HiringGrants getters and return mismatches against
 * the intended wiring (empty when correct). Slots that were not deployed are
 * not checked.
 * @param {*} publicClient
 * @param {{ sink?: string, grants?: string, escrow: string }} addrs
 * @param {{ relay: string, inference?: string }} want
 */
export async function checkRelayConfig(publicClient, addrs, { relay, inference = ZERO }) {
  const want = [];
  if (addrs.sink) want.push(["sink", "relay", relay], ["sink", "inference", inference]);
  if (addrs.grants) want.push(["grants", "escrow", addrs.escrow], ["grants", "relay", relay]);
  const problems = [];
  for (const [holder, fn, expected] of want) {
    let got;
    try {
      got = await publicClient.readContract({ address: addrs[holder], abi: RELAY_CONFIG_ABI, functionName: fn });
    } catch (e) {
      problems.push(`${holder}.${fn}() unreadable: ${e.shortMessage || e.message}`);
      continue;
    }
    if (getAddress(got) !== getAddress(expected)) problems.push(`${holder}.${fn}() is ${got}, expected ${expected}`);
  }
  return problems;
}

/**
 * Deploy and wire the protocol.
 * @param {{
 *   publicClient: any, walletClient: any,
 *   asset?: string, relay?: string, inference?: string,
 *   sink?: boolean, grants?: boolean,
 *   params?: Partial<typeof DEFAULT_PARAMS>,
 *   artifacts?: (name: string) => any,
 *   order?: string[],
 * }} opts  `order` exists only so tests can prove a mis-ordered deploy is detected.
 */
export async function deployProtocol(opts) {
  const { publicClient, walletClient } = opts;
  const asset = getAddress(opts.asset ?? ZERO);
  const relay = getAddress(opts.relay ?? ZERO);
  const inference = getAddress(opts.inference ?? ZERO);
  const sink = !!opts.sink;
  const grants = !!opts.grants;
  const params = { ...DEFAULT_PARAMS, ...(opts.params || {}) };
  const artifacts = opts.artifacts ?? fileArtifacts();
  validateVerificationParams(params);

  if ((sink || grants) && asset !== ZERO) throw new Error("deploy.mjs: RelaySink and HiringGrants require the native ETH asset");
  if (sink && (relay === ZERO || inference === ZERO)) throw new Error("deploy.mjs: --sink needs --relay and --inference");
  if (grants && relay === ZERO) throw new Error("deploy.mjs: --grants needs --relay");

  const names = [...CORE, ...(sink ? ["RelaySink"] : []), ...(grants ? ["HiringGrants"] : [])];
  const loaded = Object.fromEntries(names.map((n) => [n, artifacts(n)]));
  const missing = names.filter((n) => !loaded[n]);
  if (missing.length) throw new MissingArtifactsError(missing, artifacts.dir ?? "the artifact loader");

  const deployer = getAddress(walletClient.account.address);
  const nonce = await publicClient.getTransactionCount({ address: deployer, blockTag: "pending" });
  const plan = planDeployment({ deployer, nonce, sink, grants });

  const ctor = {
    RelaySink: () => [relay, inference],
    BondRegistry: () => [
      asset, plan.escrow, plan.panel, relay,
      params.minVerifierStake, params.minProviderStake, params.maxVerifiers,
    ],
    VerifierPanel: () => [plan.registry, plan.escrow, plan.ledger, params.minPool, params.drawTimeout],
    ReputationLedger: () => [plan.escrow, plan.panel],
    PassEscrow: () => [
      asset, plan.registry, plan.panel, plan.ledger, plan.sink ?? ZERO,
      params.capMultiplier, params.earnedCapBps, params.minLock, params.maxLiveSubs,
    ],
    HiringGrants: () => [plan.escrow, relay],
  };
  const key = {
    RelaySink: "sink", BondRegistry: "registry", VerifierPanel: "panel",
    ReputationLedger: "ledger", PassEscrow: "escrow", HiringGrants: "grants",
  };
  const order = opts.order ?? [
    ...(sink ? ["RelaySink"] : []), ...CORE, ...(grants ? ["HiringGrants"] : []),
  ];

  const deployed = {};
  const receipts = {};
  for (const name of order) {
    const art = loaded[name];
    const hash = await walletClient.deployContract({
      abi: art.abi,
      bytecode: art.bytecode,
      args: ctor[name](),
      account: walletClient.account,
      chain: walletClient.chain ?? null,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`deploy.mjs: ${name} deployment reverted (${hash})`);
    deployed[key[name]] = getAddress(receipt.contractAddress);
    receipts[key[name]] = receipt;
  }

  const drift = Object.entries(deployed)
    .filter(([k, a]) => getAddress(plan[k]) !== a)
    .map(([k, a]) => `${k} deployed at ${a}, predicted ${plan[k]}`);
  if (drift.length) throw new Error(`deploy.mjs: nonce drift, wiring would be wrong:\n  ${drift.join("\n  ")}`);
  await assertWiring(publicClient, deployed);
  // Config checks run against every real contract. A test that swaps a mock
  // into a slot through `artifacts` (for example MockEscrowCaller in the escrow
  // slot) skips only the checks whose getters that mock does not have.
  const hasFn = (name, fn) => (loaded[name].abi || []).some((x) => x.type === "function" && x.name === fn);
  const skippedChecks = [];
  if (hasFn("BondRegistry", "minVerifierStake") && hasFn("VerifierPanel", "minPool")) {
    const configProblems = await checkVerificationConfig(publicClient, deployed, { asset, relay, params });
    if (configProblems.length)
      throw new Error(`deploy.mjs: registry/panel config mismatch:\n  ${configProblems.join("\n  ")}`);
  } else skippedChecks.push("registry/panel config (mock artifact)");
  if (hasFn("PassEscrow", "capMultiplier")) {
    const escrowProblems = await checkEscrowConfig(publicClient, deployed.escrow, { asset, sink: deployed.sink, params });
    if (escrowProblems.length) throw new Error(`deploy.mjs: escrow config mismatch:\n  ${escrowProblems.join("\n  ")}`);
  } else skippedChecks.push("escrow config (mock artifact)");
  if (sink || grants) {
    const relayProblems = await checkRelayConfig(publicClient, deployed, { relay, inference });
    if (relayProblems.length) throw new Error(`deploy.mjs: relay config mismatch:\n  ${relayProblems.join("\n  ")}`);
  }

  const codeHashes = {};
  for (const [k, a] of Object.entries(deployed)) codeHashes[k] = keccak256(await publicClient.getCode({ address: a }));
  const firstBlock = Object.values(receipts).reduce((m, r) => (r.blockNumber < m ? r.blockNumber : m), 2n ** 64n);
  const block = await publicClient.getBlock({ blockNumber: firstBlock });

  let assetMeta = { address: asset, symbol: "ETH", decimals: 18 };
  if (asset !== ZERO) {
    const [symbol, decimals] = await Promise.all([
      publicClient.readContract({ address: asset, abi: erc20Abi, functionName: "symbol" }).catch(() => "TOKEN"),
      publicClient.readContract({ address: asset, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
    ]);
    assetMeta = { address: asset, symbol, decimals: Number(decimals) };
  }

  const chainId = await publicClient.getChainId();
  const network = {
    chainId,
    name: chainId === LOCAL_CHAIN_ID ? "anvil" : `chain-${chainId}`,
    rpc: opts.rpc ?? publicClient.transport?.url ?? "",
    rpcBackups: opts.rpcBackups ?? [],
    contracts: deployed,
    codeHashes,
    deploymentBlock: Number(firstBlock),
    deploymentBlockHash: block.hash,
    asset: assetMeta,
    ipfsGateways: opts.ipfsGateways ?? [],
    feeUnit: String(opts.feeUnit ?? params.minLock),
    rewardUnit: String(opts.rewardUnit ?? params.minLock * 10n),
    params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    unaudited: true,
    deployed: true,
  };
  return { addresses: deployed, plan, network, receipts, skippedChecks };
}

/** Write protocol/deployments/<chainId>.json (or `file`). */
export function writeDeployment(network, file) {
  const out = file ?? path.join(repoRoot, "protocol/deployments", `${network.chainId}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(network, null, 2)}\n`);
  return out;
}

function parseCli(argv) {
  const o = { rpc: "http://127.0.0.1:8545", params: {}, write: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${a} needs a value`);
      return x;
    };
    if (a === "--rpc") o.rpc = v();
    else if (a === "--key-env") o.keyEnv = v();
    else if (a === "--asset") o.asset = v();
    else if (a === "--relay") o.relay = v();
    else if (a === "--inference") o.inference = v();
    else if (a === "--sink") o.sink = true;
    else if (a === "--grants") o.grants = true;
    else if (a === "--out") o.out = v();
    else if (a === "--no-write") o.write = false;
    else if (a === "--param") {
      const [k, val] = v().split("=");
      if (!(k in DEFAULT_PARAMS)) throw new Error(`unknown param ${k}`);
      o.params[k] = k === "maxLiveSubs" ? Number(val) : BigInt(val);
    } else if (/^0x[0-9a-fA-F]{64}$/.test(a)) {
      throw new Error("refusing a private key in argv; use --key-env <VAR>");
    } else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

async function main() {
  const o = parseCli(process.argv.slice(2));
  const transport = http(o.rpc);
  const probe = createPublicClient({ transport });
  const chainId = await probe.getChainId();
  if (chainId !== LOCAL_CHAIN_ID)
    throw new Error(`deploy.mjs: chainId ${chainId} refused. This phase deploys to local anvil (31337) only; nothing is broadcast publicly.`);
  const chain = {
    id: chainId, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [o.rpc] } },
  };
  const publicClient = createPublicClient({ chain, transport });
  let account;
  if (o.keyEnv) {
    const pk = process.env[o.keyEnv];
    if (!pk) throw new Error(`deploy.mjs: env var ${o.keyEnv} is empty`);
    const { privateKeyToAccount } = await import("viem/accounts");
    account = privateKeyToAccount(pk);
  } else {
    const [first] = await publicClient.request({ method: "eth_accounts" });
    if (!first) throw new Error("deploy.mjs: node has no unlocked accounts; pass --key-env");
    account = { address: getAddress(first), type: "json-rpc" };
  }
  const walletClient = createWalletClient({ account, chain, transport });
  const res = await deployProtocol({ publicClient, walletClient, ...o, rpc: o.rpc });
  console.log("UNAUDITED / TESTNET ONLY. Local anvil deployment:");
  console.log(JSON.stringify(res.addresses, null, 2));
  if (o.write) console.log(`wrote ${writeDeployment(res.network, o.out)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(e instanceof MissingArtifactsError ? 2 : 1);
  });
}
