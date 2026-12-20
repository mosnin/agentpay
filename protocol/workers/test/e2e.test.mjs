// End-to-end: real contracts through deploy.mjs, the real SDK, 8 verifier
// workers, 2 provider workers and a keeper running in-process, and the buyer
// using the passpay CLI. LOCAL ANVIL ONLY (port 18552 unless
// PASSPAY_TEST_PORT_E2E is set). UNAUDITED / TESTNET ONLY.
//
// The content store is a local DirStore (stands in for IPFS). Time only moves
// when this test calls evm_increaseTime, so every phase is driven explicitly:
// draw (keeper) -> commits -> +commit window -> reveals -> +reveal window ->
// tally (keeper) -> +challenge window -> claim or finalizeFail.
//
// X4 already-passing job -> BadJob, buyer refunded
// X1 hidden-test job posted with the CLI; baseline FAIL; provider A's correct
//    patch passes; provider A claims; `passpay decrypt` reproduces the patch;
//    the ledger shows COMPLETED; the buyer reveals the hidden bundle
// X2 provider B's protected-path patch -> Failed -> finalizeFail -> claimBond back
// X3 provider B's public-pass, hidden-fail patch -> Failed
// X5 one verifier killed before reveal -> its lock is slashed to the burn
//    sink in the registry and the round still resolves PASS 2-of-3
// X6 escrow and registry conservation at the end
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, getAddress, hexToString } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { startAnvil } from "../../test/lib/anvil.mjs";
import { ensureBuilt, loadAbis } from "../../test/lib/build.mjs";
import { assertConservation } from "../../test/lib/assert-conservation.mjs";
import { DEFAULT_PARAMS, deployProtocol } from "../../scripts/deploy.mjs";
import { DirStore } from "../../sdk/store.mjs";
import { decodeLogs, protocolEventAbi } from "../../sdk/contracts.mjs";
import { OUTCOME, VERDICT } from "../../sdk/verdict.mjs";
import { startVerifier } from "../verifier.mjs";
import { startProvider } from "../provider.mjs";
import { startKeeper, JOB, SUB, ROUND } from "../keeper.mjs";
import { createFixtureSolver } from "../solvers/fixture-solver.mjs";
import { FIXTURE, materializeRepo, readPatch } from "./lib/sum-repo.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "../../cli/passpay.mjs");
const MNEMONIC = "test test test test test test test test test test test junk";
const ETH = 10n ** 18n;
const REWARD = 10n ** 17n;
const FEE = 10n ** 15n;
const CLAIM_BOND = 2n * 10n ** 15n;
const APPEAL_BOND = 3n * 10n ** 15n;
const TESTS_BOND = 10n ** 16n;
const W = { commit: 600, reveal: 600, challenge: 3600, claim: 3600 };
const quiet = process.env.PASSPAY_E2E_VERBOSE ? undefined : () => {};

let node;
let tmp;
let network;
let networkFile;
let abis;
let store;
let c;
const workers = { verifiers: new Map(), providers: {}, keeper: null };
const accts = {};
const repos = {};

const SINK = "0x000000000000000000000000000000000000dEaD";
const dev = (i) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const read = (role, functionName, args = []) => node.publicClient.readContract({ ...c[role], functionName, args });

async function waitFor(fn, label, timeoutMs = 120_000) {
  const t0 = Date.now();
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function cli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, HOME: tmp, BUYER_KEY: accts.buyerKey },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const buyerFlags = () => ["--network", networkFile, "--key-env", "BUYER_KEY", "--store", path.join(tmp, "store"), "--state", path.join(tmp, "buyer")];

async function postJob(repo, { hidden = false } = {}) {
  const args = [
    "post", ...buyerFlags(),
    "--repo", repo.dir, "--commit", repo.commit,
    "--test", "node --test --test-reporter=tap test/**/*.test.mjs",
    "--required", "sum adds",
    "--protected", "test/**,hidden/**,package.json",
    "--reward", String(REWARD), "--fee", String(FEE), "--claim-bond", String(CLAIM_BOND), "--appeal-bond", String(APPEAL_BOND),
    "--deadline", "48", "--timeout", "60", "--max-patch-bytes", "4096",
    ...(hidden ? ["--hidden", path.join(FIXTURE, "hidden"), "--tests-bond", String(TESTS_BOND)] : []),
  ];
  const r = await cli(args);
  assert.equal(r.code, 0, `passpay post failed: ${r.stderr}\n${r.stdout}`);
  const m = /jobId (\d+)/.exec(r.stdout);
  assert.ok(m, r.stdout);
  return BigInt(m[1]);
}

/** Drive one panel round to the end of its reveal window. */
async function driveRound(roundId, { onDrawn, killAfterCommit } = {}) {
  await node.mine(3);
  const info = await waitFor(async () => {
    const i = await read("panel", "roundInfo", [roundId]);
    return Number(i[0]) === ROUND.Voting ? i : null;
  }, `draw of round ${roundId}`);
  const members = info[5].map((m) => getAddress(m));
  assert.equal(members.length, 3);
  if (onDrawn) await onDrawn(members);
  await waitFor(async () => {
    for (const m of members) if (BigInt((await read("panel", "vote", [roundId, m]))[0]) === 0n) return false;
    return true;
  }, `commits in round ${roundId}`);
  let killed = null;
  if (killAfterCommit) {
    killed = members[0];
    await workers.verifiers.get(killed).stop();
    workers.verifiers.delete(killed);
  }
  await node.increaseTime(W.commit + 1);
  const live = members.filter((m) => m !== killed);
  await waitFor(async () => {
    for (const m of live) if (!(await read("panel", "vote", [roundId, m]))[3]) return false;
    return true;
  }, `reveals in round ${roundId}`);
  await node.increaseTime(W.reveal + 1);
  return { members, killed };
}

const jobStatus = async (id) => Number((await read("escrow", "job", [id])).status);
const subStatus = async (id) => Number((await read("escrow", "sub", [id])).status);

async function eventsSince(fromBlock, name) {
  const logs = await node.publicClient.getLogs({ address: [c.escrow.address, c.panel.address, c.registry.address, c.ledger.address], fromBlock, toBlock: "latest" });
  return decodeLogs(logs, protocolEventAbi(abis)).filter((e) => !name || e.eventName === name);
}

async function shareTests(roundId) {
  const r = await cli(["share-tests", String(roundId), ...buyerFlags()]);
  assert.equal(r.code, 0, `share-tests failed: ${r.stderr}`);
}

before(async () => {
  ensureBuilt();
  abis = loadAbis();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-e2e-"));
  node = await startAnvil({ name: "e2e" });
  console.log(`# e2e: local anvil only (${node.url}); nothing is broadcast to any public network`);
  const res = await deployProtocol({
    publicClient: node.publicClient,
    walletClient: node.wallet(0),
    params: { ...DEFAULT_PARAMS, minPool: 5n },
  });
  assert.deepEqual(res.skippedChecks, []);
  network = { ...res.network, rpc: node.url };
  networkFile = path.join(tmp, "network.json");
  fs.writeFileSync(networkFile, JSON.stringify(network, null, 2));
  c = Object.fromEntries(
    Object.entries({ escrow: "PassEscrow", panel: "VerifierPanel", registry: "BondRegistry", ledger: "ReputationLedger" }).map(([r, n]) => [
      r,
      { address: network.contracts[r], abi: abis[n] },
    ]),
  );
  store = new DirStore(path.join(tmp, "store"));
  console.log(`# store: ${store.label}`);

  const buyer = dev(1);
  accts.buyer = buyer.address;
  accts.buyerKey = bytesToHex(buyer.getHdKey().privateKey);
  for (const v of ["x1", "x2", "x3", "x5"]) repos[v] = materializeRepo("buggy", tmp);
  repos.x4 = materializeRepo("fixed", tmp);

  const common = { network, publicClient: node.publicClient, store, abis, intervalMs: 150, log: quiet };
  const pA = dev(2);
  const pB = dev(3);
  accts.A = pA.address;
  accts.B = pB.address;
  workers.providers.A = await startProvider({
    ...common,
    account: pA,
    journalDir: path.join(tmp, "journal-A"),
    solver: createFixtureSolver({ byRepo: { [repos.x1.dir]: "correct", [repos.x5.dir]: "correct" } }),
    register: { stake: ETH },
  });
  workers.providers.B = await startProvider({
    ...common,
    account: pB,
    journalDir: path.join(tmp, "journal-B"),
    solver: createFixtureSolver({ byRepo: { [repos.x2.dir]: "protected", [repos.x3.dir]: "public-only" } }),
    policy: { prerun: false },
    register: { stake: ETH },
  });
  accts.verifiers = [];
  // Round 1 needs 3 members plus an appeal reserve of 5, so 8 verifiers.
  for (const i of [4, 5, 6, 7, 8, 9, 10, 12]) {
    const acct = dev(i);
    const v = await startVerifier({ ...common, account: acct, journalDir: path.join(tmp, `journal-v${i}`), register: { stake: ETH } });
    workers.verifiers.set(getAddress(acct.address), v);
    accts.verifiers.push(getAddress(acct.address));
  }
  workers.keeper = await startKeeper({ ...common, account: dev(11) });
  assert.equal(await read("registry", "verifierCount"), 8n);
});

after(async () => {
  for (const v of workers.verifiers.values()) await v.stop();
  for (const p of Object.values(workers.providers)) await p.stop();
  await workers.keeper?.stop();
  await node?.stop();
});

test("X4: a job whose required test already passes at C is BadJob and the buyer is refunded", async () => {
  const before = await read("escrow", "owed", [accts.buyer]);
  const jobId = await postJob(repos.x4);
  const job = await read("escrow", "job", [jobId]);
  await driveRound(job.baselineRound);
  await waitFor(async () => (await jobStatus(jobId)) === JOB.BadJob, "BadJob");
  const info = await read("panel", "roundInfo", [job.baselineRound]);
  assert.equal(Number(info[1]), OUTCOME.PASS, "baseline quorum PASS");
  assert.equal((await read("escrow", "owed", [accts.buyer])) - before, REWARD, "reward refunded to refundTo");
  assert.equal((await read("escrow", "job", [jobId])).subs.length, 0, "no provider submitted to a BadJob");
});

test("X1: hidden-test job via the CLI, baseline FAIL, correct patch PASS, claim, decrypt, ledger COMPLETED", async () => {
  const jobId = await postJob(repos.x1, { hidden: true });
  const status = await cli(["status", String(jobId), "--network", networkFile]);
  assert.equal(status.code, 0);
  assert.match(status.stdout, new RegExp(`job ${jobId}: Baseline`));
  const job = await read("escrow", "job", [jobId]);
  await driveRound(job.baselineRound, { onDrawn: () => shareTests(job.baselineRound) });
  await waitFor(async () => (await jobStatus(jobId)) === JOB.Open, "job Open after baseline FAIL");
  assert.equal(Number((await read("panel", "roundInfo", [job.baselineRound]))[1]), OUTCOME.FAIL);

  const subs = await waitFor(async () => {
    const s = (await read("escrow", "job", [jobId])).subs;
    return s.length ? s : null;
  }, "provider A submission");
  const subId = subs[0];
  const sub = await read("escrow", "sub", [subId]);
  assert.equal(getAddress(sub.provider), getAddress(accts.A));
  await driveRound(sub.round1, { onDrawn: () => shareTests(sub.round1) });
  await waitFor(async () => (await subStatus(subId)) === SUB.Passed, "sub Passed");
  assert.equal(Number((await read("escrow", "sub", [subId])).verdict), OUTCOME.PASS, "full PASS with hidden tests");
  for (const ev of await eventsSince(0n, "VoteRevealed"))
    if (ev.args.roundId === sub.round1) assert.equal(Number(ev.args.verdict), VERDICT.PASS);

  const fromBlock = await node.publicClient.getBlockNumber();
  await node.increaseTime(W.challenge + 1);
  await waitFor(async () => (await jobStatus(jobId)) === JOB.Completed, "provider A claims");
  const done = (await eventsSince(fromBlock, "Completed")).find((e) => e.args.jobId === jobId);
  assert.equal(done.args.subId, subId);

  const out = path.join(tmp, "x1-patch.diff");
  const dec = await cli(["decrypt", String(jobId), "--out", out, "--network", networkFile, "--store", path.join(tmp, "store")]);
  assert.equal(dec.code, 0, dec.stderr);
  assert.equal(fs.readFileSync(out, "utf8"), readPatch("correct"), "decrypt reproduces the exact patch bytes");

  const stats = await read("ledger", "provider", [accts.A]);
  assert.equal(stats.completed, 1n);
  assert.equal(stats.earned, REWARD);
  const outcomes = (await eventsSince(0n, "ProviderOutcome")).filter((e) => e.args.jobId === jobId);
  assert.ok(outcomes.some((e) => Number(e.args.outcome) === 1), "ledger records COMPLETED");

  const owedBefore = await read("escrow", "owed", [accts.buyer]);
  const rev = await cli(["reveal-hidden", String(jobId), ...buyerFlags()]);
  assert.equal(rev.code, 0, rev.stderr);
  assert.equal((await read("escrow", "owed", [accts.buyer])) - owedBefore, TESTS_BOND, "testsBond back to the buyer after the reveal");
  const st2 = await cli(["status", String(jobId), "--network", networkFile]);
  assert.match(st2.stdout, /Completed/);
  assert.match(st2.stdout, /Claimed/);
});

test("X2: a protected-path patch is Failed, then finalizeFail returns the claimBond", async () => {
  const jobId = await postJob(repos.x2);
  const job = await read("escrow", "job", [jobId]);
  await driveRound(job.baselineRound);
  await waitFor(async () => (await jobStatus(jobId)) === JOB.Open, "job Open");
  const [subId] = await waitFor(async () => {
    const s = (await read("escrow", "job", [jobId])).subs;
    return s.length ? s : null;
  }, "provider B submission");
  const sub = await read("escrow", "sub", [subId]);
  assert.equal(getAddress(sub.provider), getAddress(accts.B));
  await driveRound(sub.round1);
  await waitFor(async () => (await subStatus(subId)) === SUB.Failed, "sub Failed");
  const fromBlock = await node.publicClient.getBlockNumber();
  await node.increaseTime(W.challenge + 1);
  await waitFor(async () => (await subStatus(subId)) === SUB.FailedFinal, "keeper finalizeFail");
  const credits = (await eventsSince(fromBlock, "Credited")).filter((e) => getAddress(e.args.account) === getAddress(accts.B));
  assert.ok(
    credits.some((e) => e.args.amount === CLAIM_BOND && hexToString(e.args.reason, { size: 32 }) === "CLAIM_BOND_RETURN"),
    "claimBond credited back to provider B",
  );
  assert.equal(await jobStatus(jobId), JOB.Open, "the job stays open after a fail");
});

test("X3: a public-pass, hidden-fail patch is Failed", async () => {
  const jobId = await postJob(repos.x3, { hidden: true });
  const job = await read("escrow", "job", [jobId]);
  await driveRound(job.baselineRound, { onDrawn: () => shareTests(job.baselineRound) });
  await waitFor(async () => (await jobStatus(jobId)) === JOB.Open, "job Open");
  const [subId] = await waitFor(async () => {
    const s = (await read("escrow", "job", [jobId])).subs;
    return s.length ? s : null;
  }, "provider B submission");
  const sub = await read("escrow", "sub", [subId]);
  await driveRound(sub.round1, { onDrawn: () => shareTests(sub.round1) });
  await waitFor(async () => (await subStatus(subId)) === SUB.Failed, "sub Failed");
  assert.equal(Number((await read("escrow", "sub", [subId])).verdict), OUTCOME.FAIL);
  await node.increaseTime(W.challenge + 1);
  await waitFor(async () => (await subStatus(subId)) === SUB.FailedFinal, "finalizeFail");
});

test("X5: a verifier killed before reveal is slashed to the burn sink; the round resolves 2-of-3", async () => {
  const jobId = await postJob(repos.x5);
  const job = await read("escrow", "job", [jobId]);
  await driveRound(job.baselineRound);
  await waitFor(async () => (await jobStatus(jobId)) === JOB.Open, "job Open");
  const [subId] = await waitFor(async () => {
    const s = (await read("escrow", "job", [jobId])).subs;
    return s.length ? s : null;
  }, "provider A submission");
  const sub = await read("escrow", "sub", [subId]);
  const params = await read("panel", "roundParams", [sub.round1]);
  const lock = BigInt(params[4]);
  const owedA = await read("registry", "owed", [accts.A]);
  const owedSink = await read("registry", "owed", [SINK]);
  let stakeBefore;
  const { killed } = await driveRound(sub.round1, {
    killAfterCommit: true,
    onDrawn: async (members) => {
      stakeBefore = (await read("registry", "stakeOf", [members[0]]))[0];
    },
  });
  assert.ok(killed);
  await waitFor(async () => (await subStatus(subId)) === SUB.Passed, "sub Passed 2-of-3");
  const reveals = (await eventsSince(0n, "VoteRevealed")).filter((e) => e.args.roundId === sub.round1);
  assert.equal(reveals.length, 2, "only two members revealed");
  assert.equal(Number((await read("panel", "roundInfo", [sub.round1]))[1]), OUTCOME.PASS);
  assert.equal((await read("registry", "owed", [SINK])) - owedSink, lock, "the non-revealer's full lock went to the burn sink");
  assert.equal(await read("registry", "owed", [accts.A]), owedA, "the provider gets nothing from a non-reveal slash");
  assert.equal(stakeBefore - (await read("registry", "stakeOf", [killed]))[0], lock, "the killed verifier lost its lock");
  const vo = (await eventsSince(0n, "VerifierOutcome")).find((e) => e.args.roundId === sub.round1 && getAddress(e.args.verifier) === killed);
  assert.equal(Number(vo.args.outcome), 3, "ledger records NON_REVEAL");
  await node.increaseTime(W.challenge + 1);
  await waitFor(async () => (await jobStatus(jobId)) === JOB.Completed, "provider A claims X5");
});

test("X6: escrow and registry conservation hold at the end", async () => {
  // Let every worker finish what is due (withdrawals, keeper calls).
  await new Promise((r) => setTimeout(r, 1500));
  const everyone = [...new Set([accts.buyer, accts.A, accts.B, ...accts.verifiers, dev(11).address, node.accounts[0], SINK].map((a) => getAddress(a)))];
  const sum = async (role, fn) => {
    let t = 0n;
    for (const a of everyone) t += BigInt(await read(role, fn, [a]));
    return t;
  };
  // Escrow liabilities: owed, plus funds of open jobs, unsettled tests bonds,
  // live submissions' bonds and held seat fees.
  const jobCount = await read("escrow", "jobCount");
  let jobsHeld = 0n;
  let subsHeld = 0n;
  for (let j = 1n; j <= jobCount; j++) {
    const job = await read("escrow", "job", [j]);
    const st = Number(job.status);
    if (st === JOB.Baseline) jobsHeld += BigInt(job.reward) + BigInt(job.testsBond) + 3n * BigInt(job.verifierFee);
    else if (st === JOB.Open) jobsHeld += BigInt(job.reward) + BigInt(job.testsBond);
    else if (st === JOB.Completed && !job.testsSettled) jobsHeld += BigInt(job.testsBond);
    for (const s of job.subs) {
      const sub = await read("escrow", "sub", [s]);
      const ss = Number(sub.status);
      if (ss >= SUB.Drawing && ss <= SUB.Appealed) subsHeld += BigInt(job.claimBond) + BigInt(sub.feesHeld) + (ss === SUB.Appealed ? BigInt(job.appealBond) : 0n);
    }
  }
  await assertConservation(node.publicClient, {
    holder: c.escrow.address,
    parts: { owed: await sum("escrow", "owed"), jobs: jobsHeld, subs: subsHeld },
    label: "escrow",
  });
  let stake = 0n;
  let unbonding = 0n;
  for (const a of everyone) {
    const m = await read("registry", "member", [a]);
    stake += BigInt(m[5]);
    unbonding += BigInt(m[7]);
  }
  await assertConservation(node.publicClient, {
    holder: c.registry.address,
    parts: { stake, unbonding, owed: await sum("registry", "owed") },
    label: "registry",
  });
  // Open jobs X2 and X3 still hold their reward; providers withdrew their earnings.
  assert.equal(await read("escrow", "owed", [accts.A]), 0n, "provider A withdrew");
});
