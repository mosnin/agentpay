#!/usr/bin/env node
// passpay: buyer CLI for PassPay bounties (and for anyone withdrawing their own
// funds). UNAUDITED. TESTNET / LOCAL ANVIL ONLY: writes are refused on any
// chain other than local anvil (31337).
//
// The private key is read ONLY from the environment variable named by
// --key-env. It is never accepted in argv and never printed.
//
// Commands (all take --network <network.json>):
//   post --repo <path|url> --commit <sha|ref> --test "<argv>" --required <ids> --protected <globs>
//        --reward <amt> --fee <amt> --claim-bond <amt> --appeal-bond <amt> --deadline <hours>
//        [--hidden <dir> --tests-bond <amt> [--hidden-test "<argv>"]] [--setup "<argv>"]...
//        [--timeout <sec>] [--max-patch-bytes <n>] [--commit-window <s>] [--reveal-window <s>]
//        [--challenge-window <s>] [--claim-window <s>] [--refund-to <addr>] [--dry-run]
//        --store <dir|kubo-url> --key-env <VAR> [--state <dir>]
//   status <jobId>
//   share-tests <roundId>   --store --key-env [--state]
//   appeal <subId>          --key-env
//   cancel <jobId>          --key-env
//   finalize-cancel <jobId> --key-env
//   reveal-hidden <jobId>   --store --key-env [--state]
//   withdraw [--to <addr>] [--registry] --key-env
//   decrypt <jobId> --out <file> --store
//   bundle-hidden <dir> --out <file> [--hidden-test "<argv>"]   (offline: writes a
//        passpay-hidden/v1 bundle for the dApp's hidden tests upload; no network)
// Amounts: a plain integer is base units (wei); a decimal or a value suffixed
// with the asset symbol ("0.1", "0.1eth") is parsed with the asset decimals.
// Lists (--required, --protected) are comma separated and may be repeated.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, getAddress, hexToBytes, parseUnits, zeroAddress } from "viem";
import { scanLogs } from "../sdk/events.mjs";
import { decodeLogs, protocolEventAbi } from "../sdk/contracts.mjs";
import { bundleSha256, hiddenTestsCommit, postJobValue, termsBytes, termsHash, toJobParams, validateTerms, TERMS_KIND, TERMS_VERSION } from "../sdk/terms.mjs";
import { ciphertextHash, decryptPatch, encryptPatch, newKey, sealTo } from "../sdk/seal.mjs";
import { newSalt, OUTCOME_NAME } from "../sdk/verdict.mjs";
import { createSender } from "../workers/lib/tx.mjs";
import { bundleFromDir, encodeShare } from "../workers/lib/hidden.mjs";
import {
  accountFromKeyEnv, assertLocalChain, chainNow, contractHandles, loadAbis, loadNetwork, makeClients, openStore,
  parseArgs, splitArgv, UsageError,
} from "../workers/lib/context.mjs";

const JOB_STATUS = ["None", "Baseline", "Open", "Completed", "Cancelled", "Expired", "BadJob"];
const SUB_STATUS = ["None", "Drawing", "Voting", "Passed", "Failed", "Appealed", "Claimed", "Lapsed", "FailedFinal", "Inconclusive"];
const ROUND_STATUS = ["Pending", "Voting", "Resolved", "NoPool", "Released"];
const BUYER_FUNCTIONS = ["postJob", "shareTests", "appeal", "requestCancel", "finalizeCancel", "revealHiddenTests", "withdraw"];

const USAGE = `passpay <command> --network <network.json> [options]   (UNAUDITED, local anvil only)
commands: post | status <jobId> | share-tests <roundId> | appeal <subId> | cancel <jobId>
          finalize-cancel <jobId> | reveal-hidden <jobId> | withdraw | decrypt <jobId> --out <file>
          bundle-hidden <dir> --out <file> [--hidden-test "<argv>"]   (offline, no --network)
keys are read only from the env var named by --key-env`;

export function parseAmount(s, decimals = 18, symbol = "ETH", name = "amount") {
  if (s === undefined || s === null || s === "") throw new UsageError(`--${name} is required`);
  const v = String(s).trim();
  if (/^\d+$/.test(v)) return BigInt(v);
  const m = new RegExp(`^(\\d+(?:\\.\\d+)?)\\s*(${symbol}|eth|ether)?$`, "i").exec(v);
  if (!m || (!m[2] && !v.includes("."))) throw new UsageError(`--${name}: cannot parse amount ${v}`);
  return parseUnits(m[1], decimals);
}

const list = (vals) => (vals ?? []).flatMap((v) => String(v).split(",")).map((x) => x.trim()).filter(Boolean);
const int = (v, d, name) => {
  if (v === undefined) return d;
  if (!/^\d+$/.test(String(v))) throw new UsageError(`--${name} must be an integer`);
  return Number(v);
};

function resolveRepo(repo, commit) {
  if (!repo) throw new UsageError("--repo is required");
  if (!commit) throw new UsageError("--commit is required");
  const local = !/^[a-z][a-z0-9+.-]*:\/\//i.test(repo) && fs.existsSync(repo);
  const url = local ? path.resolve(repo) : repo;
  if (/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return { url, commit };
  if (!local) throw new UsageError("--commit must be a full hex commit id for a remote repo");
  const r = spawnSync("git", ["rev-parse", "--verify", `${commit}^{commit}`], { cwd: url, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME ?? "/tmp" } });
  if (r.status !== 0) throw new UsageError(`cannot resolve ${commit} in ${url}`);
  return { url, commit: r.stdout.trim() };
}

function stateFile(flags, network) {
  const dir = path.resolve(flags.state ?? ".passpay/buyer");
  return path.join(dir, `${network.chainId}-${network.contracts.escrow.toLowerCase()}.json`);
}
function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return { jobs: {} };
    throw e;
  }
}
function writeState(file, st) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(st, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dfd = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch {
    // Directory fsync is not supported everywhere; the file itself is synced.
  }
}

// The secrets of a job: by jobId once linked, else by the termsHash recorded
// onchain. post writes the termsHash entry durably BEFORE it sends postJob, so
// a crash or RPC timeout after broadcast does not lose the salt and key.
async function jobSecrets(ctx, file, jobId) {
  const st = readState(file);
  const linked = st.jobs?.[String(jobId)];
  if (linked) return linked;
  const j = await ctx.read("escrow", "job", [BigInt(jobId)]);
  const byTerms = st.terms?.[String(j.termsHash).toLowerCase()];
  if (!byTerms) return undefined;
  st.jobs = st.jobs ?? {};
  st.jobs[String(jobId)] = byTerms;
  writeState(file, st);
  return byTerms;
}

async function scanEvents(ctx, names) {
  const raw = await scanLogs({
    client: ctx.publicClient,
    address: [ctx.c.escrow.address, ctx.c.panel.address],
    fromBlock: BigInt(ctx.network.deploymentBlock ?? 0),
  });
  return decodeLogs(raw, protocolEventAbi(ctx.abis)).filter((e) => !names || names.includes(e.eventName));
}

async function context(flags, { write }) {
  const network = loadNetwork(flags.network);
  const abis = await loadAbis();
  const { publicClient } = makeClients({ network, rpc: flags.rpc });
  const chainId = await publicClient.getChainId();
  if (Number(chainId) !== Number(network.chainId)) throw new UsageError(`RPC chainId ${chainId} differs from the network file (${network.chainId})`);
  const c = contractHandles(network, abis);
  const ctx = { network, abis, publicClient, c, chainId };
  ctx.read = (role, fn, args = []) => publicClient.readContract({ ...c[role], functionName: fn, args });
  if (write) {
    assertLocalChain(chainId);
    const account = accountFromKeyEnv(flags["key-env"]);
    const { walletClient } = makeClients({ network, account, publicClient, rpc: flags.rpc });
    ctx.account = account;
    ctx.me = getAddress(account.address);
    ctx.sender = createSender({
      publicClient,
      walletClient,
      policy: {
        chainId: Number(chainId),
        allow: { [c.escrow.address.toLowerCase()]: BUYER_FUNCTIONS, [c.registry.address.toLowerCase()]: ["withdraw"] },
        ...(flags["max-value"] ? { maxValue: BigInt(flags["max-value"]) } : {}),
      },
    });
  }
  return ctx;
}

async function cmdPost(flags, out) {
  const network = loadNetwork(flags.network);
  const { publicClient } = makeClients({ network, rpc: flags.rpc });
  const decimals = Number(network.asset?.decimals ?? 18);
  const symbol = network.asset?.symbol ?? "ETH";
  const amt = (k) => parseAmount(flags[k], decimals, symbol, k).toString();
  const { url, commit } = resolveRepo(flags.repo, flags.commit);
  if (!flags.test) throw new UsageError("--test \"<argv>\" is required");
  const { now } = await chainNow(publicClient);
  const hours = Number(flags.deadline);
  if (!Number.isFinite(hours) || hours <= 0) throw new UsageError("--deadline <hours> must be a positive number");
  const windows = {
    commit: int(flags["commit-window"], 600, "commit-window"),
    reveal: int(flags["reveal-window"], 600, "reveal-window"),
    challenge: int(flags["challenge-window"], 3600, "challenge-window"),
    claim: int(flags["claim-window"], 3600, "claim-window"),
  };
  let hidden = null;
  if (flags.hidden) {
    const bundle = bundleFromDir(flags.hidden, flags["hidden-test"] ? { argv: splitArgv(flags["hidden-test"]) } : {});
    const salt = newSalt();
    hidden = { bundle, salt, hash: hiddenTestsCommit(salt, bundle) };
  }
  const terms = {
    version: TERMS_VERSION,
    kind: TERMS_KIND,
    chainId: Number(network.chainId),
    escrow: getAddress(network.contracts.escrow),
    asset: getAddress(network.asset?.address ?? zeroAddress),
    repo: { url, commit },
    setup: (flags.setup ?? []).map((s) => splitArgv(s)),
    test: { argv: splitArgv(flags.test), requiredTests: list(flags.required) },
    protectedGlobs: list(flags.protected),
    timeoutSec: int(flags.timeout, 60, "timeout"), // must fit the commit window (offchain-r2-03)
    runs: 3,
    maxPatchBytes: int(flags["max-patch-bytes"], 65536, "max-patch-bytes"),
    ...(hidden ? { hiddenTests: { hash: hidden.hash } } : {}),
    reward: amt("reward"),
    verifierFee: amt("fee"),
    claimBond: amt("claim-bond"),
    appealBond: amt("appeal-bond"),
    testsBond: flags["tests-bond"] !== undefined ? amt("tests-bond") : "0",
    deadline: Number(now) + Math.round(hours * 3600),
    windows,
  };
  const v = validateTerms(terms, { now });
  if (!v.valid) {
    out(`invalid terms, nothing sent:\n  ${v.errors.join("\n  ")}`);
    return 1;
  }
  const hash = termsHash(terms);
  out(`termsHash ${hash}`);
  if (flags["dry-run"]) {
    out(new TextDecoder().decode(termsBytes(terms)));
    return 0;
  }
  const ctx = await context(flags, { write: true });
  const store = openStore(flags.store);
  const termsCID = await store.put(termsBytes(terms));
  out(`termsCID ${termsCID} (${store.label ?? "store"})`);
  let hiddenState = null;
  if (hidden) {
    const key = newKey();
    const { ciphertext } = encryptPatch(key, hidden.bundle);
    const cid = await store.put(ciphertext);
    hiddenState = { salt: hidden.salt, key: bytesToHex(key), cid, bundleSha256: bundleSha256(hidden.bundle) };
    out(`hidden bundle pinned encrypted as ${cid}`);
  }
  const params = toJobParams(terms, { controller: ctx.me, refundTo: flags["refund-to"] ?? ctx.me, termsCID });
  // Persist the secrets (fsync) keyed by termsHash before anything is sent.
  const file = stateFile(flags, ctx.network);
  const entry = { termsHash: hash, termsCID, ...(hiddenState ? { hidden: hiddenState } : {}) };
  const pre = readState(file);
  pre.jobs = pre.jobs ?? {};
  pre.terms = pre.terms ?? {};
  pre.terms[hash.toLowerCase()] = entry;
  writeState(file, pre);
  const receipt = await ctx.sender.send({ ...ctx.c.escrow, functionName: "postJob", args: [params], value: postJobValue(terms) });
  const ev = decodeLogs(receipt.logs, protocolEventAbi(ctx.abis)).find((e) => e.eventName === "JobPosted");
  const jobId = ev.args.jobId.toString();
  const st = readState(file);
  st.jobs = st.jobs ?? {};
  st.jobs[jobId] = entry;
  writeState(file, st);
  out(`jobId ${jobId}`);
  out(`baselineRound ${(await ctx.read("escrow", "job", [BigInt(jobId)])).baselineRound}`);
  return 0;
}

async function cmdStatus(flags, pos, out) {
  const jobId = BigInt(pos[0] ?? NaN);
  const ctx = await context(flags, { write: false });
  const j = await ctx.read("escrow", "job", [jobId]);
  if (Number(j.status) === 0) {
    out(`job ${jobId}: not found`);
    return 1;
  }
  out(`job ${jobId}: ${JOB_STATUS[Number(j.status)]}`);
  out(`  reward ${j.reward} fee ${j.verifierFee} claimBond ${j.claimBond} appealBond ${j.appealBond} testsBond ${j.testsBond}`);
  out(`  controller ${j.controller} refundTo ${j.refundTo} deadline ${j.deadline} liveSubs ${j.liveSubs}`);
  const br = await ctx.read("panel", "roundInfo", [j.baselineRound]);
  out(`  baseline round ${j.baselineRound}: ${ROUND_STATUS[Number(br[0])]} outcome ${OUTCOME_NAME[Number(br[1])] ?? "NONE"}`);
  for (const sid of j.subs) {
    const s = await ctx.read("escrow", "sub", [sid]);
    const r1 = await ctx.read("panel", "roundInfo", [s.round1]);
    out(`  sub ${sid}: ${SUB_STATUS[Number(s.status)]} provider ${s.provider} verdict ${OUTCOME_NAME[Number(s.verdict)] ?? "NONE"} round ${s.round1} (${ROUND_STATUS[Number(r1[0])]})`);
  }
  if (Number(j.winner) !== 0) out(`  winner sub ${j.winner}`);
  return 0;
}

async function cmdShareTests(flags, pos, out) {
  const roundId = BigInt(pos[0] ?? NaN);
  const ctx = await context(flags, { write: true });
  const jobId = await ctx.read("escrow", "roundJob", [roundId]);
  const st = await jobSecrets(ctx, stateFile(flags, ctx.network), jobId);
  if (!st?.hidden) throw new UsageError(`no hidden-test secrets for job ${jobId} in the buyer state`);
  const info = await ctx.read("panel", "roundInfo", [roundId]);
  if (Number(info[0]) !== 1) throw new UsageError(`round ${roundId} is ${ROUND_STATUS[Number(info[0])]}, not Voting`);
  const payload = encodeShare({ key: st.hidden.key, cid: st.hidden.cid, salt: st.hidden.salt });
  const envelopes = [];
  for (const m of info[5]) {
    const pub = await ctx.read("registry", "encKey", [m]);
    envelopes.push(BigInt(pub) === 0n ? "0x" : bytesToHex(sealTo(pub, payload)));
  }
  await ctx.sender.send({ ...ctx.c.escrow, functionName: "shareTests", args: [roundId, envelopes] });
  out(`shared hidden tests with ${envelopes.length} members of round ${roundId} (job ${jobId})`);
  return 0;
}

async function cmdAppeal(flags, pos, out) {
  const subId = BigInt(pos[0] ?? NaN);
  const ctx = await context(flags, { write: true });
  const s = await ctx.read("escrow", "sub", [subId]);
  const j = await ctx.read("escrow", "job", [s.jobId]);
  const value = BigInt(j.appealBond) + 5n * BigInt(j.verifierFee);
  await ctx.sender.send({ ...ctx.c.escrow, functionName: "appeal", args: [subId], value });
  out(`appealed sub ${subId} (paid ${value})`);
  return 0;
}

async function cmdSimple(fn, label, flags, pos, out) {
  const id = BigInt(pos[0] ?? NaN);
  const ctx = await context(flags, { write: true });
  await ctx.sender.send({ ...ctx.c.escrow, functionName: fn, args: [id] });
  out(`${label} ${id}`);
  return 0;
}

async function cmdRevealHidden(flags, pos, out) {
  const jobId = BigInt(pos[0] ?? NaN);
  const ctx = await context(flags, { write: true });
  const st = await jobSecrets(ctx, stateFile(flags, ctx.network), jobId);
  if (!st?.hidden) throw new UsageError(`no hidden-test secrets for job ${jobId} in the buyer state`);
  const store = openStore(flags.store);
  const bundle = decryptPatch(hexToBytes(st.hidden.key), await store.get(st.hidden.cid));
  const bundleCID = await store.put(bundle);
  await ctx.sender.send({
    ...ctx.c.escrow,
    functionName: "revealHiddenTests",
    args: [jobId, st.hidden.salt, bundleSha256(bundle), bundleCID],
  });
  out(`revealed hidden tests of job ${jobId} as ${bundleCID}`);
  return 0;
}

async function cmdWithdraw(flags, out) {
  const ctx = await context(flags, { write: true });
  const to = getAddress(flags.to ?? ctx.me);
  const role = flags.registry ? "registry" : "escrow";
  const owed = await ctx.read(role, "owed", [ctx.me]);
  if (BigInt(owed) === 0n) {
    out(`nothing owed by the ${role}`);
    return 0;
  }
  await ctx.sender.send({ ...ctx.c[role], functionName: "withdraw", args: [to] });
  out(`withdrew ${owed} from the ${role} to ${to}`);
  return 0;
}

async function cmdDecrypt(flags, pos, out) {
  const jobId = BigInt(pos[0] ?? NaN);
  if (!flags.out) throw new UsageError("--out <file> is required");
  const ctx = await context(flags, { write: false });
  const events = await scanEvents(ctx, ["Completed", "Submitted"]);
  const done = events.find((e) => e.eventName === "Completed" && e.args.jobId === jobId);
  if (!done) throw new UsageError(`job ${jobId} is not completed: no key has been published`);
  const sub = events.find((e) => e.eventName === "Submitted" && e.args.subId === done.args.subId);
  const store = openStore(flags.store);
  const ct = await store.get(sub.args.patchCID);
  if (ciphertextHash(ct) !== sub.args.ciphertextHash) throw new Error("ciphertext does not match the onchain ciphertextHash");
  const patch = decryptPatch(hexToBytes(done.args.key), ct);
  fs.writeFileSync(flags.out, patch);
  out(`wrote ${patch.length} bytes of the patch of sub ${done.args.subId} to ${flags.out}`);
  return 0;
}

/** Offline: build the plaintext hidden bundle the dApp expects. Never commits or shares anything. */
function cmdBundleHidden(flags, positionals, out) {
  const dir = positionals[0];
  if (!dir || !flags.out) throw new UsageError("usage: bundle-hidden <dir> --out <file> [--hidden-test \"<argv>\"]");
  const bundle = bundleFromDir(dir, flags["hidden-test"] ? { argv: splitArgv(flags["hidden-test"]) } : {});
  fs.writeFileSync(flags.out, bundle, { mode: 0o600 });
  out(`wrote ${flags.out} (${bundle.length} bytes, sha256 ${bundleSha256(bundle)}); keep it private until you reveal it`);
  return 0;
}

/**
 * Run the CLI. Returns the exit code. `out` receives every line of output.
 * @param {string[]} argv
 */
export async function main(argv, { out = (l) => console.log(l) } = {}) {
  const [cmd, ...rest] = argv;
  const { flags, positionals } = parseArgs(rest, {
    booleans: ["dry-run", "registry"],
    multi: ["required", "protected", "setup"],
  });
  switch (cmd) {
    case "post":
      return cmdPost(flags, out);
    case "status":
      return cmdStatus(flags, positionals, out);
    case "share-tests":
      return cmdShareTests(flags, positionals, out);
    case "appeal":
      return cmdAppeal(flags, positionals, out);
    case "cancel":
      return cmdSimple("requestCancel", "cancel requested for job", flags, positionals, out);
    case "finalize-cancel":
      return cmdSimple("finalizeCancel", "cancelled job", flags, positionals, out);
    case "reveal-hidden":
      return cmdRevealHidden(flags, positionals, out);
    case "withdraw":
      return cmdWithdraw(flags, out);
    case "decrypt":
      return cmdDecrypt(flags, positionals, out);
    case "bundle-hidden":
      return cmdBundleHidden(flags, positionals, out);
    case undefined:
    case "help":
    case "--help":
      out(USAGE);
      return cmd ? 0 : 2;
    default:
      throw new UsageError(`unknown command ${cmd}\n${USAGE}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      if (e instanceof UsageError) {
        console.error(`error: ${e.message}`);
        process.exit(e.exitCode);
      }
      console.error(`error: ${e?.shortMessage ?? e?.message ?? String(e)}`);
      process.exit(1);
    });
}
