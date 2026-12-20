// U2 escrow core acceptance tests: PassEscrow and ReputationLedger against
// MockPanel, MockRegistry and MockSink. LOCAL ANVIL ONLY (port 18548 unless
// PASSPAY_TEST_PORT_ESCROW is set). UNAUDITED / TESTNET ONLY.
//
// Every case asserts exact owed balances and ends with assertConservation:
//   assetBalance(escrow) == Σ owed + Σ open job reward and testsBond held
//     + Σ unsettled seat fees + Σ claimBonds held + Σ appealBonds held.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  keccak256,
  maxUint256,
  pad,
  parseEventLogs,
  toHex,
  zeroAddress,
} from "viem";
import { startAnvil } from "./lib/anvil.mjs";
import { ensureBuilt, load } from "./lib/build.mjs";
import { assertConservation, assertDrained, assetBalance } from "./lib/assert-conservation.mjs";
import { DEFAULT_PARAMS, checkEscrowConfig } from "../scripts/deploy.mjs";

// ---------------------------------------------------------------- constants
const OUT = { PASS: 1, FAIL: 2, PPO: 3, FLAKY: 4, NO_QUORUM: 5, NO_POOL: 6 };
const JOB = { None: 0, Baseline: 1, Open: 2, Completed: 3, Cancelled: 4, Expired: 5, BadJob: 6 };
const SUB = {
  None: 0, Drawing: 1, Voting: 2, Passed: 3, Failed: 4, Appealed: 5,
  Claimed: 6, Lapsed: 7, FailedFinal: 8, Inconclusive: 9,
};
const TERMINAL = new Set([SUB.Claimed, SUB.Lapsed, SUB.FailedFinal, SUB.Inconclusive]);
const BASELINE_BASE = 2n ** 128n - 1n;

const R = 1_000_000n; // reward
const F = 10_000n; // verifier fee per seat
const CB = 50_000n; // claim bond
const AB = 100_000n; // appeal bond
const TB = 200_000n; // tests bond
const MIN_LOCK = 1_000n;
const STAKE = R / 5n; // exactly enough cap for R with capMultiplier 5
const W = { commit: 600, reveal: 600, challenge: 3600, claim: 3600 };
const HOUR = 3600;
const DAY = 86_400;

let node;
let A; // artifacts
let acct; // named accounts

before(async () => {
  ensureBuilt();
  A = {
    escrow: load("PassEscrow"),
    ledger: load("ReputationLedger"),
    panel: load("MockPanel"),
    registry: load("MockRegistry"),
    sink: load("MockSink"),
    token: load("PassToken"),
    fee: load("FeeToken"),
    rr: load("ReentrantReceiver"),
  };
  node = await startAnvil({ name: "escrow" });
  const a = node.accounts;
  acct = {
    deployer: a[0], buyer: a[1], provA: a[2], provB: a[3],
    v1: a[4], v2: a[5], v3: a[6], v4: a[7], v5: a[8], v6: a[9], v7: a[10],
    stranger: a[11], alt: a[12], controller: a[13], refundTo: a[14], provC: a[15],
  };
});

after(async () => {
  await node?.stop();
});

// ------------------------------------------------------------------ fixture

const dep = async (...a) => getAddress(await node.deploy(...a));

/**
 * Fresh deployment. kind: "token" (PassToken), "eth" or "fee" (FeeToken).
 * Ledger and escrow are wired by nonce prediction, like deploy.mjs.
 */
async function fresh({ kind = "token", sink = false } = {}) {
  const { deployer } = acct;
  let asset = zeroAddress;
  if (kind === "token") asset = await dep(A.token, ["Pass USD", "pUSD", 6]);
  if (kind === "fee") asset = await dep(A.fee, [100n]);
  const registry = await dep(A.registry, [asset]);
  const panel = await dep(A.panel, []);
  const sinkAddr = sink ? await dep(A.sink, []) : zeroAddress;
  const nonce = await node.publicClient.getTransactionCount({ address: deployer });
  const predictedEscrow = getContractAddress({ from: deployer, nonce: BigInt(nonce + 1) });
  const ledger = await dep(A.ledger, [predictedEscrow, panel]);
  const escrow = await dep(A.escrow, [asset, registry, panel, ledger, sinkAddr, 5n, 5000n, MIN_LOCK, 8]);
  assert.equal(escrow, predictedEscrow, "nonce-predicted escrow address");
  const ctx = { kind, asset, registry, panel, ledger, escrow, sink: sinkAddr, extra: [] };
  await w(acct.deployer, panel, A.panel, "setEscrow", [escrow]);

  if (kind !== "eth") {
    const art = kind === "fee" ? A.fee : A.token;
    for (const who of node.accounts) {
      await w(who, asset, art, "mint", [who, 10n ** 12n]);
      await w(who, asset, art, "approve", [escrow, maxUint256]);
    }
  }
  for (const p of [acct.provA, acct.provB, acct.provC]) await w(acct.deployer, registry, A.registry, "setProvider", [p, STAKE]);
  return ctx;
}

async function w(from, address, art, functionName, args = [], value) {
  try {
    return await node.write(from, { address, abi: art.abi, functionName, args, value });
  } catch (e) {
    const m = /reverted \((0x[0-9a-f]{64})\)/.exec(e.message);
    if (m && process.env.DEBUG_TRACE) {
      const t = await node.rpc("debug_traceTransaction", [m[1], { tracer: "callTracer" }]);
      console.log(JSON.stringify(t, null, 1).slice(0, 6000));
    }
    throw e;
  }
}
const r = (address, art, functionName, args = []) => node.read({ address, abi: art.abi, functionName, args });

const E = (ctx, from, fn, args = [], value) => w(from, ctx.escrow, A.escrow, fn, args, value);
const job = (ctx, id) => r(ctx.escrow, A.escrow, "job", [id]);
const sub = (ctx, id) => r(ctx.escrow, A.escrow, "sub", [id]);
const owed = (ctx, who) => r(ctx.escrow, A.escrow, "owed", [who]);
const mround = (ctx, id) => r(ctx.panel, A.panel, "rounds", [id]);
const events = (receipt, eventName) =>
  parseEventLogs({ abi: A.escrow.abi, logs: receipt.logs, eventName });

async function params(over = {}) {
  const now = await node.now();
  return {
    termsHash: keccak256(toHex("terms")),
    termsCID: "bafkreiterms",
    reward: R,
    verifierFee: F,
    claimBond: CB,
    appealBond: AB,
    testsBond: 0n,
    hiddenTestsHash: pad("0x00"),
    deadline: now + BigInt(10 * DAY),
    windows: { ...W },
    controller: zeroAddress,
    refundTo: zeroAddress,
    ...over,
  };
}

const postCost = (p) => p.reward + p.testsBond + 3n * p.verifierFee;

async function post(ctx, over = {}, from = acct.buyer) {
  const p = await params(over);
  const value = ctx.kind === "eth" ? postCost(p) : undefined;
  const rc = await E(ctx, from, "postJob", [p], value);
  const [ev] = events(rc, "JobPosted");
  return { jobId: ev.args.jobId, p, rc };
}

async function setResult(ctx, roundId, outcome, majority = [], others = []) {
  await w(acct.deployer, ctx.panel, A.panel, "setResult", [roundId, outcome, majority, others]);
}

/** Post and run the baseline to FAIL (job Open). Baseline majority is v1, v2, v3 unless given. */
async function openJob(ctx, over = {}, { majority = [acct.v1, acct.v2, acct.v3], others = [] } = {}, from) {
  const res = await post(ctx, over, from);
  const j = await job(ctx, res.jobId);
  await setResult(ctx, j.baselineRound, OUT.FAIL, majority, others);
  await E(ctx, acct.stranger, "tallyBaseline", [res.jobId]);
  assert.equal((await job(ctx, res.jobId)).status, JOB.Open);
  return res;
}

function newKey(seed) {
  const key = keccak256(toHex(`K-${seed}`));
  return { key, commit: keccak256(key) };
}

async function submit(ctx, jobId, provider, seed = provider) {
  const j = await job(ctx, jobId);
  const { key, commit } = newKey(`${seed}-${jobId}`);
  const value = ctx.kind === "eth" ? 3n * j.verifierFee + j.claimBond : undefined;
  const rc = await E(ctx, provider, "submit", [jobId, keccak256(toHex(`ct-${seed}`)), commit, "bafkreipatch"], value);
  const [ev] = events(rc, "Submitted");
  return { subId: ev.args.subId, roundId: ev.args.roundId, key, rc };
}

async function tallySub(ctx, s, outcome, majority = [acct.v4, acct.v5, acct.v6], others = []) {
  await setResult(ctx, s.roundId, outcome, majority, others);
  return E(ctx, acct.stranger, "tally", [s.subId]);
}

/** Independent liability fold over every job and submission. */
async function liabilities(ctx) {
  const jobCount = await r(ctx.escrow, A.escrow, "jobCount");
  const subCount = await r(ctx.escrow, A.escrow, "subCount");
  let held = 0n;
  let seatFees = 0n;
  let claimBonds = 0n;
  let appealBonds = 0n;
  const jobs = {};
  for (let i = 1n; i <= jobCount; i++) {
    const j = await job(ctx, i);
    jobs[i] = j;
    if (j.status === JOB.Baseline) {
      held += j.reward + j.testsBond;
      seatFees += 3n * j.verifierFee;
    } else if (j.status === JOB.Open) held += j.reward + j.testsBond;
    // Completed, Cancelled or Expired with the hidden-test reveal pending.
    else if ([JOB.Completed, JOB.Cancelled, JOB.Expired].includes(j.status) && !j.testsSettled) held += j.testsBond;
  }
  for (let i = 1n; i <= subCount; i++) {
    const s = await sub(ctx, i);
    const j = jobs[s.jobId];
    seatFees += s.feesHeld;
    if (!TERMINAL.has(s.status)) claimBonds += j.claimBond;
    if (s.status === SUB.Appealed) appealBonds += j.appealBond;
  }
  let owedSum = 0n;
  const seen = new Set();
  for (const a of [...node.accounts, ...ctx.extra]) {
    if (seen.has(a)) continue;
    seen.add(a);
    owedSum += await owed(ctx, a);
  }
  return { owed: owedSum, jobFunds: held, seatFees, claimBonds, appealBonds };
}

async function conserve(ctx, label) {
  await assertConservation(node.publicClient, {
    holder: ctx.escrow,
    asset: ctx.asset,
    parts: await liabilities(ctx),
    label: `escrow conservation (${label})`,
  });
}

/** Every party withdraws; the escrow must end empty. */
async function drainAll(ctx) {
  for (const a of node.accounts) {
    if ((await owed(ctx, a)) > 0n) await E(ctx, a, "withdraw", [a]);
  }
}

async function assertOwed(ctx, expected) {
  for (const [name, amt] of Object.entries(expected)) {
    assert.equal(await owed(ctx, acct[name] ?? name), amt, `owed[${name}]`);
  }
}

async function provStats(ctx, who) {
  return r(ctx.ledger, A.ledger, "provider", [who]);
}

// ==================================================================== cases

test("E1 ERC-20 happy path: baseline FAIL, submit, PASS, challenge, claim with K", async () => {
  const ctx = await fresh();
  const balBefore = await assetBalance(node.publicClient, ctx.asset, acct.buyer);
  const { jobId, rc } = await post(ctx);
  assert.equal(await assetBalance(node.publicClient, ctx.asset, acct.buyer), balBefore - (R + 3n * F));
  const [posted] = events(rc, "JobPosted");
  assert.equal(posted.args.reward, R);
  assert.deepEqual(posted.args.windows, W);
  let j = await job(ctx, jobId);
  assert.equal(j.status, JOB.Baseline);
  const br = await mround(ctx, j.baselineRound);
  assert.equal(br[0], BASELINE_BASE + jobId, "baseline subRef");
  assert.equal(br[1], 3); // n
  assert.equal(br[2], 2); // k
  assert.equal(br[3], R / 2n, "lockPerSeat = max(minLock, ceil(reward/2))");
  assert.equal(br[4], acct.buyer, "baseline round payer is refundTo");
  const exOps = await r(ctx.panel, A.panel, "excludeOpsOf", [j.baselineRound]);
  assert.ok(exOps.includes(pad(acct.buyer.toLowerCase())), "buyer operator excluded");
  await conserve(ctx, "after post");

  // Baseline FAIL with a 2-1 split: v3 is the minority.
  await setResult(ctx, j.baselineRound, OUT.FAIL, [acct.v1, acct.v2], [acct.v3]);
  const tb = await E(ctx, acct.stranger, "tallyBaseline", [jobId]);
  assert.equal(events(tb, "BaselineTallied")[0].args.outcome, OUT.FAIL);
  j = await job(ctx, jobId);
  assert.equal(j.status, JOB.Open);
  assert.equal((await mround(ctx, j.baselineRound))[13], true, "baseline resolved");
  assert.equal((await mround(ctx, j.baselineRound))[14], 1, "baseline locks released");
  await assertOwed(ctx, { v1: F, v2: F, v3: 0n, buyer: F });
  await conserve(ctx, "after baseline");

  const provBal = await assetBalance(node.publicClient, ctx.asset, acct.provA);
  const s = await submit(ctx, jobId, acct.provA);
  assert.equal(await assetBalance(node.publicClient, ctx.asset, acct.provA), provBal - (3n * F + CB), "provider pays 3*fee + claimBond");
  assert.equal((await sub(ctx, s.subId)).status, SUB.Drawing);
  assert.equal((await mround(ctx, s.roundId))[4], acct.provA, "round 1 payer is the provider");
  await conserve(ctx, "after submit");

  await tallySub(ctx, s, OUT.PASS, [acct.v4, acct.v5, acct.v6]);
  let sv = await sub(ctx, s.subId);
  assert.equal(sv.status, SUB.Passed);
  await assertOwed(ctx, { v4: F, v5: F, v6: F, provA: 0n });
  await assert.rejects(E(ctx, acct.provA, "claim", [s.subId, s.key]), /TooEarly/);
  await conserve(ctx, "after tally");

  await node.increaseTime(W.challenge);
  await assert.rejects(E(ctx, acct.stranger, "claim", [s.subId, s.key]), /NotProvider/);
  const crc = await E(ctx, acct.provA, "claim", [s.subId, s.key]);
  const [done] = events(crc, "Completed");
  assert.equal(done.args.key, s.key, "Completed publishes K");
  assert.equal(done.args.reward, R);
  assert.equal(done.args.provider, acct.provA);
  j = await job(ctx, jobId);
  sv = await sub(ctx, s.subId);
  assert.equal(j.status, JOB.Completed);
  assert.equal(j.winner, s.subId);
  assert.equal(sv.status, SUB.Claimed);
  assert.equal(j.liveSubs, 0);
  assert.equal((await mround(ctx, s.roundId))[14], 1, "round 1 locks released at claim");
  await assertOwed(ctx, { provA: R + CB, buyer: F, v1: F, v2: F, v4: F, v5: F, v6: F });
  assert.equal(await r(ctx.ledger, A.ledger, "earned", [acct.provA]), R, "ledger earned");
  const ps = await provStats(ctx, acct.provA);
  assert.equal(ps.completed, 1n);
  assert.equal(ps.feesPaid, 3n * F);
  assert.equal(ps.uniqueBuyerOperators, 1n);
  const bs = await r(ctx.ledger, A.ledger, "buyer", [pad(acct.buyer.toLowerCase())]);
  assert.equal(bs.posted, 1n);
  assert.equal(bs.completed, 1n);
  assert.equal(await r(ctx.escrow, A.escrow, "capOf", [acct.provA]), 5n * STAKE + R / 2n, "cap grows with earned");
  await conserve(ctx, "after claim");

  await drainAll(ctx);
  await assertDrained(node.publicClient, { holder: ctx.escrow, asset: ctx.asset, label: "E1 escrow" });
  await conserve(ctx, "drained");
});

test("E2 wrong key reverts BadKey; after claimDeadline a stranger reopens and claimBond goes to refundTo", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx, { controller: acct.controller, refundTo: acct.refundTo });
  const s = await submit(ctx, jobId, acct.provA);
  await tallySub(ctx, s, OUT.PASS);
  await node.increaseTime(W.challenge);
  await assert.rejects(E(ctx, acct.provA, "claim", [s.subId, keccak256(toHex("wrong"))]), /BadKey/);
  await assert.rejects(E(ctx, acct.stranger, "reopenUnclaimed", [s.subId]), /TooEarly/);
  await node.increaseTime(W.claim + 1);
  await assert.rejects(E(ctx, acct.provA, "claim", [s.subId, s.key]), /TooLate/);
  const rc = await E(ctx, acct.stranger, "reopenUnclaimed", [s.subId]);
  assert.equal(events(rc, "Lapsed").length, 1);
  assert.equal((await sub(ctx, s.subId)).status, SUB.Lapsed);
  const j = await job(ctx, jobId);
  assert.equal(j.status, JOB.Open, "job reopens");
  assert.equal(j.liveSubs, 0);
  await assertOwed(ctx, { refundTo: CB, provA: 0n, buyer: 0n, controller: 0n });
  assert.equal((await provStats(ctx, acct.provA)).lapsed, 1n);
  assert.equal((await mround(ctx, s.roundId))[14], 1, "locks released on lapse");
  await conserve(ctx, "E2");
});

test("E3 FAIL then finalizeFail by a stranger refunds claimBond; a second provider's PASS completes", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx);
  const s1 = await submit(ctx, jobId, acct.provA);
  await tallySub(ctx, s1, OUT.FAIL);
  assert.equal((await sub(ctx, s1.subId)).status, SUB.Failed);
  await assert.rejects(E(ctx, acct.stranger, "finalizeFail", [s1.subId]), /TooEarly/);
  await conserve(ctx, "E3 failed");
  await node.increaseTime(W.challenge);
  const fr = await E(ctx, acct.stranger, "finalizeFail", [s1.subId]);
  assert.equal(events(fr, "FailFinal").length, 1);
  assert.equal((await sub(ctx, s1.subId)).status, SUB.FailedFinal);
  await assertOwed(ctx, { provA: CB });
  assert.equal((await provStats(ctx, acct.provA)).failed, 1n);

  const s2 = await submit(ctx, jobId, acct.provB);
  await tallySub(ctx, s2, OUT.PASS);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.provB, "claim", [s2.subId, s2.key]);
  assert.equal((await job(ctx, jobId)).status, JOB.Completed);
  await assertOwed(ctx, { provA: CB, provB: R + CB, v4: 2n * F, v5: 2n * F, v6: 2n * F, v1: F });
  await conserve(ctx, "E3");
  await drainAll(ctx);
  await assertDrained(node.publicClient, { holder: ctx.escrow, asset: ctx.asset });
});

test("E4 2-1 split: the minority seat fee is refunded to the round payer, not to the minority", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx); // baseline: v1, v2, v3 all majority
  await assertOwed(ctx, { v1: F, v2: F, v3: F, buyer: 0n });
  const s = await submit(ctx, jobId, acct.provA);
  await tallySub(ctx, s, OUT.PASS, [acct.v1, acct.v2], [acct.v3]);
  await assertOwed(ctx, { v1: 2n * F, v2: 2n * F, v3: F, provA: F });
  const sv = await sub(ctx, s.subId);
  assert.equal(sv.feesHeld, 0n);
  assert.equal(sv.feesPaid, 2n * F);
  await conserve(ctx, "E4");
});

test("E5 NO_QUORUM and NO_POOL refunds (submission and baseline)", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx);

  // Tally before revealEnd reverts.
  const s0 = await submit(ctx, jobId, acct.provA, "early");
  const now = await node.now();
  await w(acct.deployer, ctx.panel, A.panel, "setVoting", [s0.roundId, now + 1000n]);
  await assert.rejects(E(ctx, acct.stranger, "tally", [s0.subId]), /TooEarly/);

  // NO_QUORUM: the two revealers are paid, the non-revealer seat refunds to the provider.
  await tallySub(ctx, s0, OUT.NO_QUORUM, [acct.v4, acct.v5], [acct.v6]);
  let sv = await sub(ctx, s0.subId);
  assert.equal(sv.status, SUB.Inconclusive);
  await assertOwed(ctx, { v4: F, v5: F, v6: 0n, provA: F + CB });
  assert.equal((await mround(ctx, s0.roundId))[14], 1, "locks released on NO_QUORUM");
  assert.equal((await provStats(ctx, acct.provA)).inconclusive, 1n);
  await conserve(ctx, "E5 no quorum");

  // FLAKY: majority paid, others refunded, claimBond back.
  const s1 = await submit(ctx, jobId, acct.provA, "flaky");
  await tallySub(ctx, s1, OUT.FLAKY, [acct.v4, acct.v5], [acct.v6]);
  assert.equal((await sub(ctx, s1.subId)).status, SUB.Inconclusive);
  await assertOwed(ctx, { v4: 2n * F, v5: 2n * F, provA: 2n * (F + CB) });

  // NO_POOL: all three fees and the claimBond go back; nothing to release.
  const s2 = await submit(ctx, jobId, acct.provA, "nopool");
  await tallySub(ctx, s2, OUT.NO_POOL);
  sv = await sub(ctx, s2.subId);
  assert.equal(sv.status, SUB.Inconclusive);
  assert.equal(sv.feesPaid, 0n);
  await assertOwed(ctx, { provA: 2n * (F + CB) + 3n * F + CB, v4: 2n * F });
  assert.equal((await mround(ctx, s2.roundId))[14], 0, "no release on NO_POOL");
  assert.equal((await job(ctx, jobId)).liveSubs, 0);
  await conserve(ctx, "E5 no pool");

  // Baseline NO_POOL: BadJob, the buyer gets every fee and the reward back.
  const { jobId: j2 } = await post(ctx, {}, acct.controller);
  const bj = await job(ctx, j2);
  await setResult(ctx, bj.baselineRound, OUT.NO_POOL);
  await E(ctx, acct.stranger, "tallyBaseline", [j2]);
  assert.equal((await job(ctx, j2)).status, JOB.BadJob);
  await assertOwed(ctx, { controller: R + 3n * F });
  // Baseline NO_QUORUM: BadJob, revealers paid, non-revealer seat refunded.
  const { jobId: j3 } = await post(ctx, {}, acct.refundTo);
  const bj3 = await job(ctx, j3);
  await setResult(ctx, bj3.baselineRound, OUT.NO_QUORUM, [acct.v1, acct.v2], [acct.v3]);
  await E(ctx, acct.stranger, "tallyBaseline", [j3]);
  assert.equal((await job(ctx, j3)).status, JOB.BadJob);
  await assertOwed(ctx, { refundTo: R + F, v1: 2n * F, v2: 2n * F });
  const nqBuyer = await r(ctx.ledger, A.ledger, "buyer", [pad(acct.refundTo.toLowerCase())]);
  assert.equal(nqBuyer.badJobs, 0n, "NO_QUORUM is not recorded as the buyer's bad job");
  await conserve(ctx, "E5 baseline");
  await drainAll(ctx);
  await conserve(ctx, "E5 drained"); // job 1 is still Open, so its reward stays
});

test("E6 baseline PASS gives BadJob with reward and testsBond refunded; submit on a BadJob reverts", async () => {
  const ctx = await fresh();
  const hidden = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [pad("0x01"), pad("0x02")]));
  const { jobId } = await post(ctx, { testsBond: TB, hiddenTestsHash: hidden });
  await conserve(ctx, "E6 posted");
  const j = await job(ctx, jobId);
  await setResult(ctx, j.baselineRound, OUT.PASS, [acct.v1, acct.v2], [acct.v3]);
  await E(ctx, acct.stranger, "tallyBaseline", [jobId]);
  assert.equal((await job(ctx, jobId)).status, JOB.BadJob);
  await assertOwed(ctx, { buyer: R + TB + F, v1: F, v2: F, v3: 0n });
  await assert.rejects(submit(ctx, jobId, acct.provA), /BadStatus/);
  await assert.rejects(E(ctx, acct.stranger, "tallyBaseline", [jobId]), /BadStatus/);
  const bs = await r(ctx.ledger, A.ledger, "buyer", [pad(acct.buyer.toLowerCase())]);
  assert.equal(bs.badJobs, 1n);
  await conserve(ctx, "E6");
});

test("E7 controller appeal against PASS: uphold, overturn and NO_QUORUM", async () => {
  const ctx = await fresh();
  const R2 = [acct.v1, acct.v2, acct.v3, acct.stranger]; // 4 of 5 seats agree (quorum is 3 of 5)
  const odd = [acct.alt];

  // (a) Uphold: appeal bond to the provider; R2 majority paid, the other seat back to the appellant.
  const { jobId } = await openJob(ctx, { controller: acct.controller, refundTo: acct.refundTo }, { majority: [acct.v1, acct.v2, acct.v3] });
  const s = await submit(ctx, jobId, acct.provA, "a");
  await tallySub(ctx, s, OUT.PASS);
  await assert.rejects(E(ctx, acct.stranger, "appeal", [s.subId]), /NotAppellant/);
  await assert.rejects(E(ctx, acct.provA, "appeal", [s.subId]), /NotAppellant/);
  const cBal = await assetBalance(node.publicClient, ctx.asset, acct.controller);
  const arc = await E(ctx, acct.controller, "appeal", [s.subId]);
  assert.equal(await assetBalance(node.publicClient, ctx.asset, acct.controller), cBal - (AB + 5n * F), "appellant pays appealBond + 5*fee");
  const [ap] = events(arc, "Appealed");
  const r2 = ap.args.roundId;
  const m2 = await mround(ctx, r2);
  assert.equal(m2[1], 5);
  assert.equal(m2[2], 3, "appeal quorum 3 of 5 (review fixes round 2)");
  assert.equal(m2[3], (R + 2n) / 3n, "appeal lockPerSeat = max(minLock, ceil(reward/3))");
  assert.equal(m2[4], acct.controller, "appeal round payer is the appellant");
  assert.equal(m2[5], s.roundId, "appeal excludes round 1 members");
  assert.equal((await sub(ctx, s.subId)).status, SUB.Appealed);
  await conserve(ctx, "E7 appealed");
  await assert.rejects(E(ctx, acct.controller, "appeal", [s.subId]), /BadStatus/);

  await setResult(ctx, r2, OUT.PASS, R2, odd);
  const tr = await E(ctx, acct.stranger, "tallyAppeal", [s.subId]);
  const [at] = events(tr, "AppealTallied");
  assert.equal(at.args.overturned, false);
  let sv = await sub(ctx, s.subId);
  assert.equal(sv.status, SUB.Passed);
  assert.equal((await mround(ctx, s.roundId))[16], 0, "no slash on uphold");
  assert.equal((await mround(ctx, s.roundId))[14], 1, "round 1 released");
  assert.equal((await mround(ctx, r2))[14], 1, "round 2 released");
  await assertOwed(ctx, { provA: AB, controller: F, alt: 0n, stranger: F });
  assert.equal(await r(ctx.escrow, A.escrow, "isFinalPass", [s.subId]), true, "upheld pass is final at once");
  await E(ctx, acct.provA, "claim", [s.subId, s.key]);
  await assertOwed(ctx, { provA: AB + R + CB });
  const bs = await r(ctx.ledger, A.ledger, "buyer", [pad(acct.controller.toLowerCase())]);
  assert.equal(bs.appealsLost, 1n);
  assert.equal((await provStats(ctx, acct.provA)).appealsWon, 1n);
  await conserve(ctx, "E7 uphold");

  // (b) Overturn: slashMajority(round1, appellant), bond back, job stays Open.
  const { jobId: j2 } = await openJob(ctx, { controller: acct.controller, refundTo: acct.refundTo });
  const s2 = await submit(ctx, j2, acct.provB, "b");
  await tallySub(ctx, s2, OUT.PASS);
  const ctlBefore = await owed(ctx, acct.controller);
  const provBBefore = await owed(ctx, acct.provB);
  const arc2 = await E(ctx, acct.controller, "appeal", [s2.subId]);
  const r22 = events(arc2, "Appealed")[0].args.roundId;
  await setResult(ctx, r22, OUT.FAIL, R2, odd);
  const tr2 = await E(ctx, acct.stranger, "tallyAppeal", [s2.subId]);
  assert.equal(events(tr2, "AppealTallied")[0].args.overturned, true);
  const m1 = await mround(ctx, s2.roundId);
  assert.equal(m1[15], acct.controller, "slashMajority to = appellant");
  assert.equal(m1[16], 1);
  // Regression (escrow-funds-r1-1, game-theory-r1-01/02, escrow-funds-r2-2):
  // restitution is capped at the appeal fees the appellant actually lost
  // (4 paid seats; the fifth seat was refunded).
  assert.equal(m1[18], 4n * F, "slash capped at the appeal fees paid to the R2 majority");
  assert.equal((await mround(ctx, r22))[17], 0, "appeal rounds reserve nothing");
  sv = await sub(ctx, s2.subId);
  assert.equal(sv.status, SUB.FailedFinal);
  assert.equal(sv.verdict, OUT.FAIL);
  assert.equal((await job(ctx, j2)).status, JOB.Open, "job stays Open");
  assert.equal(await owed(ctx, acct.controller), ctlBefore + AB + F, "bond back plus the odd seat refund");
  assert.equal(await owed(ctx, acct.provB), provBBefore + CB, "claimBond refunded on a final FAIL");
  assert.equal((await provStats(ctx, acct.provB)).appealsLost, 1n);
  await conserve(ctx, "E7 overturn");

  // (c) Appeal NO_QUORUM: status quo (Passed, final), bond returned to the appellant.
  const s3 = await submit(ctx, j2, acct.provA, "c");
  await tallySub(ctx, s3, OUT.PASS);
  const ctl3 = await owed(ctx, acct.controller);
  const arc3 = await E(ctx, acct.controller, "appeal", [s3.subId]);
  const r23 = events(arc3, "Appealed")[0].args.roundId;
  await setResult(ctx, r23, OUT.NO_QUORUM, [acct.v1, acct.v2, acct.v3], [acct.alt, acct.stranger]);
  const v1Before = await owed(ctx, acct.v1);
  await E(ctx, acct.stranger, "tallyAppeal", [s3.subId]);
  sv = await sub(ctx, s3.subId);
  assert.equal(sv.status, SUB.Passed);
  assert.equal((await mround(ctx, s3.roundId))[16], 0, "no slash on NO_QUORUM");
  assert.equal(await owed(ctx, acct.controller), ctl3 + AB + 2n * F, "bond back plus two unpaid seats");
  assert.equal(await owed(ctx, acct.v1), v1Before + F, "revealers paid on NO_QUORUM");
  // Appeal window: too late after challengeEnd on a fresh pass.
  await E(ctx, acct.provA, "claim", [s3.subId, s3.key]);
  assert.equal((await job(ctx, j2)).status, JOB.Completed);
  await conserve(ctx, "E7 no quorum");

  const { jobId: j4 } = await openJob(ctx, { controller: acct.controller, refundTo: acct.refundTo });
  const s4 = await submit(ctx, j4, acct.provA, "d");
  await tallySub(ctx, s4, OUT.PASS);
  await node.increaseTime(W.challenge);
  await assert.rejects(E(ctx, acct.controller, "appeal", [s4.subId]), /TooLate/);
  await conserve(ctx, "E7 end");
  await drainAll(ctx);
  await conserve(ctx, "E7 drained"); // job 3 is still Open with a live submission
});

test("E8 provider appeal against FAIL that overturns: Passed final, then claim", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx, { refundTo: acct.refundTo });
  const s = await submit(ctx, jobId, acct.provA);
  await tallySub(ctx, s, OUT.FAIL, [acct.v4, acct.v5], [acct.v6]);
  await assertOwed(ctx, { provA: F });
  await assert.rejects(E(ctx, acct.buyer, "appeal", [s.subId]), /NotAppellant/);
  const arc = await E(ctx, acct.provA, "appeal", [s.subId]);
  const r2 = events(arc, "Appealed")[0].args.roundId;
  await conserve(ctx, "E8 appealed");
  await setResult(ctx, r2, OUT.PASS, [acct.v1, acct.v2, acct.v3, acct.stranger], [acct.alt]);
  await E(ctx, acct.stranger, "tallyAppeal", [s.subId]);
  const m1 = await mround(ctx, s.roundId);
  assert.equal(m1[15], acct.provA, "R1 FAIL majority slashed to the provider");
  assert.equal(m1[18], 4n * F, "restitution capped at the provider's appeal fees actually paid");
  const sv = await sub(ctx, s.subId);
  assert.equal(sv.status, SUB.Passed);
  assert.equal(sv.verdict, OUT.PASS);
  assert.equal(sv.feesPaid, 2n * F + 4n * F, "provider-paid fees credited to verifiers");
  await assertOwed(ctx, { provA: F + AB + F });
  assert.equal((await provStats(ctx, acct.provA)).appealsWon, 1n);
  await E(ctx, acct.provA, "claim", [s.subId, s.key]);
  await assertOwed(ctx, { provA: 2n * F + AB + R + CB, refundTo: 0n });
  assert.equal((await provStats(ctx, acct.provA)).feesPaid, 6n * F);
  await conserve(ctx, "E8");
  await drainAll(ctx);
  await assertDrained(node.publicClient, { holder: ctx.escrow, asset: ctx.asset });
});

test("E9 claim priority: an earlier Passed submission blocks a later claim until it lapses", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx, { refundTo: acct.refundTo });
  const s1 = await submit(ctx, jobId, acct.provA);
  const s2 = await submit(ctx, jobId, acct.provB);
  await tallySub(ctx, s1, OUT.PASS);
  await node.increaseTime(W.challenge);
  await tallySub(ctx, s2, OUT.PASS);
  await node.increaseTime(W.challenge + 1);
  // s1's claimDeadline has passed, s2 is final but s1 is still Passed.
  assert.equal(await r(ctx.escrow, A.escrow, "isFinalPass", [s2.subId]), true);
  await assert.rejects(E(ctx, acct.provB, "claim", [s2.subId, s2.key]), /NotFirst/);
  await conserve(ctx, "E9 blocked");
  await E(ctx, acct.stranger, "reopenUnclaimed", [s1.subId]);
  await E(ctx, acct.provB, "claim", [s2.subId, s2.key]);
  assert.equal((await job(ctx, jobId)).winner, s2.subId);
  await assertOwed(ctx, { refundTo: CB, provB: R + CB, provA: 0n });
  await conserve(ctx, "E9");

  // A later Passed submission after completion closes at once with its bond back.
  const ctx2 = await fresh();
  const { jobId: k } = await openJob(ctx2);
  const a = await submit(ctx2, k, acct.provA);
  const b = await submit(ctx2, k, acct.provB);
  await tallySub(ctx2, a, OUT.PASS);
  await tallySub(ctx2, b, OUT.PASS);
  await node.increaseTime(W.challenge);
  await assert.rejects(E(ctx2, acct.provB, "claim", [b.subId, b.key]), /NotFirst/);
  await E(ctx2, acct.provA, "claim", [a.subId, a.key]);
  await assert.rejects(E(ctx2, acct.provB, "claim", [b.subId, b.key]), /BadStatus/);
  await E(ctx2, acct.stranger, "reopenUnclaimed", [b.subId]);
  await assertOwed(ctx2, { provB: CB, buyer: 0n });
  await conserve(ctx2, "E9 after completion");
});

test("R-escrow-claimwindow: a later Passed submission blocked by an earlier appeal keeps a full claim window and is never lapsed while blocked", async () => {
  // Regression for escrow-funds-r1-2 and game-theory-r1-04.
  const ctx = await fresh();
  const { jobId } = await openJob(ctx, { refundTo: acct.refundTo });
  const s1 = await submit(ctx, jobId, acct.provA);
  const s2 = await submit(ctx, jobId, acct.provB);
  await tallySub(ctx, s1, OUT.FAIL);
  await tallySub(ctx, s2, OUT.PASS);
  // s1 appeals its own Fail just before its appeal window closes.
  await node.increaseTime(W.challenge - 5);
  const arc = await E(ctx, acct.provA, "appeal", [s1.subId]);
  const r2 = events(arc, "Appealed")[0].args.roundId;
  // s2's original claimDeadline passes while s1 is still Appealed.
  await node.increaseTime(W.claim + 60);
  await assert.rejects(E(ctx, acct.provB, "claim", [s2.subId, s2.key]), /NotFirst/);
  await assert.rejects(E(ctx, acct.stranger, "reopenUnclaimed", [s2.subId]), /NotFirst/, "a blocked submission cannot be lapsed");
  // The appeal is upheld much later: s1 becomes FailedFinal.
  await node.increaseTime(5 * DAY);
  await setResult(ctx, r2, OUT.FAIL, [acct.v1, acct.v2, acct.v3, acct.stranger], [acct.alt]);
  await E(ctx, acct.stranger, "tallyAppeal", [s1.subId]);
  assert.equal((await sub(ctx, s1.subId)).status, SUB.FailedFinal);
  // s2 now has a full claim window from that moment.
  await node.increaseTime(W.claim - 30);
  await assert.rejects(E(ctx, acct.stranger, "reopenUnclaimed", [s2.subId]), /TooEarly/);
  await E(ctx, acct.provB, "claim", [s2.subId, s2.key]);
  await assertOwed(ctx, { provB: R + CB, refundTo: AB });
  assert.equal((await provStats(ctx, acct.provB)).lapsed, 0n);
  await conserve(ctx, "claim window");

  // Equal claimDeadlines: the second submission can still claim after the
  // first lapses.
  const ctx2 = await fresh();
  const { jobId: k } = await openJob(ctx2, { refundTo: acct.refundTo });
  const a = await submit(ctx2, k, acct.provA);
  const b = await submit(ctx2, k, acct.provB);
  await tallySub(ctx2, a, OUT.PASS);
  await tallySub(ctx2, b, OUT.PASS);
  await node.increaseTime(W.challenge + W.claim + 10);
  await assert.rejects(E(ctx2, acct.stranger, "reopenUnclaimed", [b.subId]), /NotFirst/);
  await E(ctx2, acct.stranger, "reopenUnclaimed", [a.subId]);
  await E(ctx2, acct.provB, "claim", [b.subId, b.key]);
  await assertOwed(ctx2, { refundTo: CB, provB: R + CB });
  await conserve(ctx2, "equal deadlines");
});

test("R-escrow-onelive: one live submission per provider per job", async () => {
  // Regression for escrow-funds-r1-3 and game-theory-r1-07.
  const ctx = await fresh();
  const { jobId } = await openJob(ctx);
  const s1 = await submit(ctx, jobId, acct.provA, "one");
  assert.equal(await r(ctx.escrow, A.escrow, "liveSubOf", [jobId, acct.provA]), true);
  await assert.rejects(submit(ctx, jobId, acct.provA, "two"), /TooManySubs/);
  await submit(ctx, jobId, acct.provB, "b"); // other providers are unaffected
  await tallySub(ctx, s1, OUT.FAIL);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.stranger, "finalizeFail", [s1.subId]);
  assert.equal(await r(ctx.escrow, A.escrow, "liveSubOf", [jobId, acct.provA]), false);
  await submit(ctx, jobId, acct.provA, "three"); // free again once terminal
  await conserve(ctx, "one live");
});

test("E10 refundExpired by a third party only when liveSubs == 0; a second call reverts", async () => {
  const ctx = await fresh();
  const { jobId, p } = await openJob(ctx, { refundTo: acct.refundTo });
  await assert.rejects(E(ctx, acct.stranger, "refundExpired", [jobId]), /TooEarly/);
  const s = await submit(ctx, jobId, acct.provA);
  const now = await node.now();
  await node.increaseTime(Number(p.deadline - now) + 1);
  await assert.rejects(submit(ctx, jobId, acct.provB), /TooLate/);
  await assert.rejects(E(ctx, acct.stranger, "refundExpired", [jobId]), /TooEarly/);
  await tallySub(ctx, s, OUT.FAIL);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.stranger, "finalizeFail", [s.subId]);
  const rc = await E(ctx, acct.stranger, "refundExpired", [jobId]);
  assert.equal(events(rc, "Expired").length, 1);
  assert.equal((await job(ctx, jobId)).status, JOB.Expired);
  await assertOwed(ctx, { refundTo: R, provA: CB, stranger: 0n });
  await assert.rejects(E(ctx, acct.stranger, "refundExpired", [jobId]), /BadStatus/);
  await conserve(ctx, "E10");
  await drainAll(ctx);
  await assertDrained(node.publicClient, { holder: ctx.escrow, asset: ctx.asset });
});

test("E11 cancel: a submission during the cooldown is honored; finalizeCancel waits for it", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx, { controller: acct.controller, refundTo: acct.refundTo });
  await assert.rejects(E(ctx, acct.stranger, "requestCancel", [jobId]), /NotController/);
  const rc = await E(ctx, acct.controller, "requestCancel", [jobId]);
  const [cr] = events(rc, "CancelRequested");
  assert.equal(cr.args.cancelAt, (await node.now()) + 48n * 3600n);
  await assert.rejects(E(ctx, acct.stranger, "finalizeCancel", [jobId]), /TooEarly/);
  const s = await submit(ctx, jobId, acct.provA);
  await node.increaseTime(48 * HOUR);
  await assert.rejects(E(ctx, acct.stranger, "finalizeCancel", [jobId]), /TooEarly/);
  await assert.rejects(submit(ctx, jobId, acct.provB), /TooLate/);
  await tallySub(ctx, s, OUT.FAIL);
  await assert.rejects(E(ctx, acct.stranger, "finalizeCancel", [jobId]), /TooEarly/);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.stranger, "finalizeFail", [s.subId]);
  const fc = await E(ctx, acct.stranger, "finalizeCancel", [jobId]);
  assert.equal(events(fc, "Cancelled").length, 1);
  assert.equal((await job(ctx, jobId)).status, JOB.Cancelled);
  await assertOwed(ctx, { refundTo: R, provA: CB, controller: 0n });
  const bs = await r(ctx.ledger, A.ledger, "buyer", [pad(acct.controller.toLowerCase())]);
  assert.equal(bs.cancelled, 1n);
  await conserve(ctx, "E11");
});

test("E12 exposure cap blocks a low-stake provider; same-operator and unregistered providers are rejected", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx);
  await w(acct.deployer, ctx.registry, A.registry, "setStake", [acct.provC, STAKE - 1n]);
  assert.equal(await r(ctx.escrow, A.escrow, "capOf", [acct.provC]), 5n * (STAKE - 1n));
  await assert.rejects(submit(ctx, jobId, acct.provC), /OverCap/);
  await w(acct.deployer, ctx.registry, A.registry, "setStake", [acct.provC, STAKE]);
  await assert.rejects(submit(ctx, jobId, acct.stranger), /NotEligible/);
  // provB is linked to the buyer's operator.
  await w(acct.deployer, ctx.registry, A.registry, "setOperator", [acct.provB, pad(acct.buyer.toLowerCase())]);
  await assert.rejects(submit(ctx, jobId, acct.provB), /SameOperator/);
  const s = await submit(ctx, jobId, acct.provC);
  const ex = await r(ctx.panel, A.panel, "excludeOpsOf", [s.roundId]);
  assert.equal(ex.length, 8, "payer, controller, refundTo and provider operators and addresses excluded");
  assert.equal(ex[3], pad(acct.provC.toLowerCase()));
  // Regression (panel-registry-r1-3): party addresses are passed as well as
  // their operators, so a party is excluded even if its operator changes.
  for (const a of [acct.buyer, acct.provC]) assert.ok(ex.slice(4).includes(pad(a.toLowerCase())), `address ${a} excluded`);
  assert.equal((await mround(ctx, s.roundId))[17], 5, "round 1 reserves the appeal panel (APPEAL_N)");
  await conserve(ctx, "E12");
});

test("E13 FeeToken asset: postJob reverts FeeToken", async () => {
  const ctx = await fresh({ kind: "fee" });
  await assert.rejects(post(ctx), /FeeToken/);
  await conserve(ctx, "E13");
});

test("E14 blocklisted provider: refunds and fees still withdrawable; provider withdraws to another address", async () => {
  const ctx = await fresh();
  const { jobId } = await openJob(ctx, {}, { majority: [acct.v1, acct.v2], others: [acct.v3] });
  const s = await submit(ctx, jobId, acct.provA);
  await tallySub(ctx, s, OUT.PASS);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.provA, "claim", [s.subId, s.key]);
  await w(acct.deployer, ctx.asset, A.token, "setBlocked", [acct.provA, true]);
  await assert.rejects(E(ctx, acct.provA, "withdraw", [acct.provA]), /TransferFailed/);
  await assertOwed(ctx, { provA: R + CB, buyer: F });
  // Others are unaffected.
  const bb = await assetBalance(node.publicClient, ctx.asset, acct.buyer);
  await E(ctx, acct.buyer, "withdraw", [acct.buyer]);
  assert.equal(await assetBalance(node.publicClient, ctx.asset, acct.buyer), bb + F);
  const vb = await assetBalance(node.publicClient, ctx.asset, acct.v4);
  await E(ctx, acct.v4, "withdraw", [acct.v4]);
  assert.equal(await assetBalance(node.publicClient, ctx.asset, acct.v4), vb + F);
  // The provider exits to an alternate address.
  const altBal = await assetBalance(node.publicClient, ctx.asset, acct.alt);
  const wr = await E(ctx, acct.provA, "withdraw", [acct.alt]);
  const [wd] = events(wr, "Withdrawn");
  assert.equal(wd.args.to, acct.alt);
  assert.equal(await assetBalance(node.publicClient, ctx.asset, acct.alt), altBal + R + CB);
  await assertOwed(ctx, { provA: 0n });
  await assert.rejects(E(ctx, acct.provA, "withdraw", [acct.alt]), /NothingOwed/);
  await conserve(ctx, "E14");
  await drainAll(ctx);
  await assertDrained(node.publicClient, { holder: ctx.escrow, asset: ctx.asset });
});

test("E15 hidden tests: PASS_PUBLIC_ONLY pays testsBond; reveal returns it; wrong salt reverts; forfeit after the window", async () => {
  const ctx = await fresh();
  const salt = keccak256(toHex("salt"));
  const bundle = keccak256(toHex("bundle sha256"));
  const hidden = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [salt, bundle]));
  const over = { testsBond: TB, hiddenTestsHash: hidden, refundTo: acct.refundTo };

  // (a) PASS_PUBLIC_ONLY: testsBond to the provider at claim.
  const { jobId: j1 } = await openJob(ctx, over);
  const a = await submit(ctx, j1, acct.provA);
  await tallySub(ctx, a, OUT.PPO);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.provA, "claim", [a.subId, a.key]);
  await assertOwed(ctx, { provA: R + CB + TB });
  assert.equal((await job(ctx, j1)).testsSettled, true);
  await conserve(ctx, "E15a");
  await assert.rejects(E(ctx, acct.stranger, "forfeitTestsBond", [j1]), /BadStatus/);

  // (b) PASS: testsBond held; reveal within the window returns it to refundTo.
  const { jobId: j2 } = await openJob(ctx, over);
  const b = await submit(ctx, j2, acct.provB);
  await tallySub(ctx, b, OUT.PASS);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.provB, "claim", [b.subId, b.key]);
  await assertOwed(ctx, { provB: R + CB, refundTo: 0n });
  await conserve(ctx, "E15b claimed");
  await assert.rejects(E(ctx, acct.buyer, "revealHiddenTests", [j2, keccak256(toHex("wrong")), bundle, "bafkreibundle"]), /BadHidden/);
  await assert.rejects(E(ctx, acct.stranger, "revealHiddenTests", [j2, salt, bundle, "bafkreibundle"]), /NotController/);
  await assert.rejects(E(ctx, acct.stranger, "forfeitTestsBond", [j2]), /TooEarly/);
  const rv = await E(ctx, acct.buyer, "revealHiddenTests", [j2, salt, bundle, "bafkreibundle"]);
  const [hr] = events(rv, "HiddenTestsRevealed");
  assert.equal(hr.args.bundleCID, "bafkreibundle");
  await assertOwed(ctx, { refundTo: TB });
  await conserve(ctx, "E15b revealed");

  // (c) Unrevealed: forfeit after the window by anyone, testsBond to the provider.
  const { jobId: j3 } = await openJob(ctx, over);
  const c = await submit(ctx, j3, acct.provC);
  await tallySub(ctx, c, OUT.PASS);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.provC, "claim", [c.subId, c.key]);
  await node.increaseTime(3 * DAY + 1);
  await assert.rejects(E(ctx, acct.buyer, "revealHiddenTests", [j3, salt, bundle, "x"]), /TooLate/);
  const fr = await E(ctx, acct.stranger, "forfeitTestsBond", [j3]);
  assert.equal(events(fr, "TestsBondForfeited").length, 1);
  await assertOwed(ctx, { provC: R + CB + TB });
  await assert.rejects(E(ctx, acct.stranger, "forfeitTestsBond", [j3]), /BadStatus/);
  const bs = await r(ctx.ledger, A.ledger, "buyer", [pad(acct.buyer.toLowerCase())]);
  assert.equal(bs.testsUnrevealed, 1n);
  await conserve(ctx, "E15c");
  await drainAll(ctx);
  await assertDrained(node.publicClient, { holder: ctx.escrow, asset: ctx.asset });
});

test("E16 ledger: only the immutable writers can record", async () => {
  const ctx = await fresh();
  const L = (from, fn, args) => w(from, ctx.ledger, A.ledger, fn, args);
  await assert.rejects(L(acct.stranger, "recordProvider", [acct.provA, 1n, 1n, pad("0x01"), 1, R, F]), /NotWriter/);
  await assert.rejects(L(acct.stranger, "recordBuyer", [pad("0x01"), 1n, 1, R]), /NotWriter/);
  await assert.rejects(L(acct.stranger, "recordVerifier", [acct.v1, 1n, 1]), /NotWriter/);
  assert.equal(await r(ctx.ledger, A.ledger, "escrow"), ctx.escrow);
  assert.equal(await r(ctx.ledger, A.ledger, "panel"), ctx.panel);
  // The panel may record verifiers but not providers; the escrow the reverse.
  for (const who of [ctx.panel, ctx.escrow]) {
    await node.rpc("anvil_impersonateAccount", [who]);
    await node.setBalance(who, 10n ** 18n);
  }
  try {
    const hash = await node.rpc("eth_sendTransaction", [{
      from: ctx.panel, to: ctx.ledger, gas: toHex(200_000n),
      data: encodeFunctionData({ abi: A.ledger.abi, functionName: "recordVerifier", args: [acct.v1, 7n, 1] }),
    }]);
    const rcpt = await node.publicClient.waitForTransactionReceipt({ hash });
    assert.equal(rcpt.status, "success", "panel can record a verifier outcome");
    const vs = await r(ctx.ledger, A.ledger, "verifier", [acct.v1]);
    assert.equal(vs.votes, 1n);
    assert.equal(vs.majority, 1n);
    await assert.rejects(
      node.publicClient.simulateContract({
        address: ctx.ledger, abi: A.ledger.abi, functionName: "recordProvider",
        args: [acct.provA, 1n, 1n, pad("0x01"), 1, R, F], account: ctx.panel,
      }),
      /NotWriter/,
    );
    await assert.rejects(
      node.publicClient.simulateContract({
        address: ctx.ledger, abi: A.ledger.abi, functionName: "recordProvider",
        args: [acct.provA, 1n, 1n, pad("0x01"), 99, R, F], account: ctx.escrow,
      }),
      /BadOutcome/,
    );
  } finally {
    await node.setBalance(ctx.escrow, 0n);
    await node.setBalance(ctx.panel, 0n);
    for (const who of [ctx.panel, ctx.escrow]) await node.rpc("anvil_stopImpersonatingAccount", [who]);
  }
  assert.equal(await r(ctx.ledger, A.ledger, "earned", [acct.provA]), 0n);
  await conserve(ctx, "E16");
});

test("E17 ETH asset happy path with exact msg.value", async () => {
  const ctx = await fresh({ kind: "eth" });
  const p = await params();
  await assert.rejects(E(ctx, acct.buyer, "postJob", [p], postCost(p) - 1n), /BadValue/);
  await assert.rejects(E(ctx, acct.buyer, "postJob", [p], postCost(p) + 1n), /BadValue/);
  const { jobId } = await openJob(ctx);
  assert.equal(await node.publicClient.getBalance({ address: ctx.escrow }), R + 3n * F);
  await assert.rejects(E(ctx, acct.provA, "submit", [jobId, pad("0x01"), pad("0x02"), "x"], 3n * F + CB - 1n), /BadValue/);
  const s = await submit(ctx, jobId, acct.provA);
  await conserve(ctx, "E17 submitted");
  await tallySub(ctx, s, OUT.PASS);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.provA, "claim", [s.subId, s.key]);
  await assertOwed(ctx, { provA: R + CB, v1: F, v4: F });
  await conserve(ctx, "E17 claimed");
  const before = await node.publicClient.getBalance({ address: acct.alt });
  await E(ctx, acct.provA, "withdraw", [acct.alt]);
  assert.equal(await node.publicClient.getBalance({ address: acct.alt }), before + R + CB);
  await drainAll(ctx);
  await assertDrained(node.publicClient, { holder: ctx.escrow, asset: zeroAddress });
  await conserve(ctx, "E17 drained");
});

test("E18 ReentrantReceiver cannot double-withdraw ETH", async () => {
  const ctx = await fresh({ kind: "eth" });
  const rr = await dep(A.rr, [], acct.deployer);
  ctx.extra.push(rr);
  // The receiver earns one baseline seat fee and a second one in a later round.
  const { jobId } = await openJob(ctx, {}, { majority: [rr, acct.v2] , others: [acct.v3] });
  const s = await submit(ctx, jobId, acct.provA);
  await tallySub(ctx, s, OUT.PASS, [rr, acct.v5, acct.v6]);
  assert.equal(await owed(ctx, rr), 2n * F);
  const withdrawData = encodeFunctionData({ abi: A.escrow.abi, functionName: "withdraw", args: [rr] });
  await w(acct.deployer, rr, A.rr, "arm", [ctx.escrow, withdrawData]);
  const escrowBefore = await node.publicClient.getBalance({ address: ctx.escrow });
  await w(acct.deployer, rr, A.rr, "exec", [ctx.escrow, 0n, withdrawData]);
  assert.equal(await r(rr, A.rr, "attempts"), 1n, "receiver tried to re-enter");
  assert.equal(await r(rr, A.rr, "lastReentryOk"), false, "re-entry was refused");
  assert.equal(await r(rr, A.rr, "received"), 2n * F, "paid exactly once");
  assert.equal(await node.publicClient.getBalance({ address: ctx.escrow }), escrowBefore - 2n * F);
  assert.equal(await owed(ctx, rr), 0n);
  await assert.rejects(w(acct.deployer, rr, A.rr, "exec", [ctx.escrow, 0n, withdrawData]), /CallFailed/);
  await conserve(ctx, "E18");
});

test("E19 withdrawToRelay: a reverting sink restores owed and emits RouteFailed", async () => {
  const ctx = await fresh({ kind: "eth", sink: true });
  ctx.extra.push(ctx.sink);
  const { jobId } = await openJob(ctx);
  const s = await submit(ctx, jobId, acct.provA);
  await tallySub(ctx, s, OUT.PASS);
  await node.increaseTime(W.challenge);
  await E(ctx, acct.provA, "claim", [s.subId, s.key]);
  await assert.rejects(E(ctx, acct.provA, "withdrawToRelay"), /NoRelay/, "unlinked provider");
  await w(acct.deployer, ctx.registry, A.registry, "setRelayAgent", [acct.provA, 7n]);
  await w(acct.deployer, ctx.sink, A.sink, "setRevert", [true]);
  const rc = await E(ctx, acct.provA, "withdrawToRelay");
  const [rf] = events(rc, "RouteFailed");
  assert.equal(rf.args.account, acct.provA);
  assert.equal(rf.args.amount, R + CB);
  await assertOwed(ctx, { provA: R + CB });
  await conserve(ctx, "E19 route failed");
  await w(acct.deployer, ctx.sink, A.sink, "setRevert", [false]);
  const ok = await E(ctx, acct.provA, "withdrawToRelay");
  assert.equal(events(ok, "Withdrawn")[0].args.to, ctx.sink);
  assert.equal(await r(ctx.sink, A.sink, "routed", [7n]), R + CB);
  await assertOwed(ctx, { provA: 0n });
  await conserve(ctx, "E19 routed");
  // No sink configured, or an ERC-20 asset with a sink, is refused.
  const plain = await fresh({ kind: "eth" });
  await w(acct.deployer, plain.registry, A.registry, "setRelayAgent", [acct.buyer, 7n]);
  await assert.rejects(E(plain, acct.buyer, "withdrawToRelay"), /NoRelay/);
  await assert.rejects(
    node.deploy(A.escrow, [plain.registry, plain.registry, plain.panel, plain.ledger, ctx.sink, 5n, 5000n, MIN_LOCK, 8]),
  );
});

test("E20 window and deadline bounds; testsBond requires hiddenTestsHash", async () => {
  const ctx = await fresh();
  const bad = async (over, re) => assert.rejects(post(ctx, over), re);
  const now = await node.now();
  for (const [k, v] of [["commit", 599], ["commit", 3 * DAY + 1], ["reveal", 599], ["reveal", 3 * DAY + 1],
    ["challenge", HOUR - 1], ["challenge", 7 * DAY + 1], ["claim", HOUR - 1], ["claim", 7 * DAY + 1]])
    await bad({ windows: { ...W, [k]: v } }, /BadWindows/);
  await bad({ deadline: now + BigInt(60 * DAY + 600) }, /BadDeadline/);
  await bad({ deadline: now + BigInt(W.commit + W.reveal + HOUR - 600) }, /BadDeadline/);
  await bad({ testsBond: TB }, /BadHidden/);
  await bad({ hiddenTestsHash: pad("0x01") }, /BadHidden/);
  await bad({ reward: 0n }, /BadParams/);
  await bad({ verifierFee: 0n }, /BadParams/);
  await bad({ appealBond: F - 1n }, /BadParams/);
  // Edges that are allowed.
  await post(ctx, { windows: { commit: 600, reveal: 3 * DAY, challenge: HOUR, claim: 7 * DAY } });
  await post(ctx, { deadline: now + BigInt(60 * DAY - 600) });
  await conserve(ctx, "E20");
});

test("E21 runtime size of PassEscrow and ReputationLedger is under 24,576 bytes", () => {
  for (const n of ["PassEscrow", "ReputationLedger"]) {
    const size = (load(n).deployedBytecode.length - 2) / 2;
    assert.ok(size > 0 && size < 24_576, `${n} runtime is ${size} bytes`);
    console.log(`# ${n} runtime ${size} bytes`);
  }
});

test("deploy.mjs escrow config check accepts this wiring and flags a mismatch", async () => {
  const ctx = await fresh({ kind: "eth", sink: true });
  const params = { ...DEFAULT_PARAMS, capMultiplier: 5n, earnedCapBps: 5000n, minLock: MIN_LOCK, maxLiveSubs: 8 };
  assert.deepEqual(await checkEscrowConfig(node.publicClient, ctx.escrow, { asset: zeroAddress, sink: ctx.sink, params }), []);
  const bad = await checkEscrowConfig(node.publicClient, ctx.escrow, {
    asset: zeroAddress, sink: zeroAddress, params: { ...params, minLock: 1n },
  });
  assert.equal(bad.length, 2);
  assert.match(bad.join("\n"), /relaySink/);
  assert.match(bad.join("\n"), /minLock/);
  for (const [getter, want] of [["registry", ctx.registry], ["panel", ctx.panel], ["ledger", ctx.ledger]])
    assert.equal(await r(ctx.escrow, A.escrow, getter), want, `escrow.${getter}()`);
});

// ======================================================= review fixes round 2

test("R-escrow-scan: advanceScan saves partial progress so claim never has to walk every earlier terminal submission", async () => {
  // Regression for escrow-funds-r2-1: the claim-priority walk in claim was
  // unbounded and only saved at the end of a successful claim.
  const ctx = await fresh();
  const { jobId } = await openJob(ctx, { refundTo: acct.refundTo });
  const N = 30;
  for (let i = 0; i < N; i++) {
    const s = await submit(ctx, jobId, acct.provA, `junk-${i}`);
    await tallySub(ctx, s, OUT.FLAKY); // Inconclusive: terminal at once
  }
  const good = await submit(ctx, jobId, acct.provB, "good");
  await tallySub(ctx, good, OUT.PASS);
  await node.increaseTime(W.challenge);
  const claimGas = () => node.publicClient.estimateGas({
    account: acct.provB, to: ctx.escrow,
    data: encodeFunctionData({ abi: A.escrow.abi, functionName: "claim", args: [good.subId, good.key] }),
  });
  const before = await claimGas();
  // Resumable, permissionless, bounded steps.
  await E(ctx, acct.stranger, "advanceScan", [jobId, 10n]);
  assert.equal((await job(ctx, jobId)).scan, 10);
  await E(ctx, acct.stranger, "advanceScan", [jobId, 1000n]);
  const jv = await job(ctx, jobId);
  assert.equal(jv.scan, N, "stops at the first live submission");
  assert.ok(jv.scanAt > 0n, "scanAt folds the terminal times");
  await E(ctx, acct.stranger, "advanceScan", [jobId, 1000n]); // a no-op now
  assert.equal((await job(ctx, jobId)).scan, N);
  const after = await claimGas();
  assert.ok(before - after > BigInt(N) * 2000n, `claim walk cost moved into advanceScan (${before} -> ${after})`);
  await E(ctx, acct.provB, "claim", [good.subId, good.key]);
  await assertOwed(ctx, { provB: R + CB });
  await conserve(ctx, "scan");
});

test("R-escrow-appeal: restitution equals the appeal fees actually lost, the rest is burned only for PASS<->FAIL overturns, and the appeal quorum is 3 of 5", async () => {
  // Regressions for escrow-funds-r2-2 (cap = fees paid, not 5*fee),
  // game-theory-r2-03 (full-lock burn when the overturn is provable) and
  // game-theory-r2-04 (3-of-5 appeal quorum).
  const ctx = await fresh();
  assert.equal(await r(ctx.escrow, A.escrow, "APPEAL_K"), 3);
  const over = { controller: acct.controller, refundTo: acct.refundTo };
  const cases = [
    // [round-1 verdict, appeal outcome, appellant, burn]
    [OUT.PASS, OUT.FAIL, "controller", true],
    [OUT.PPO, OUT.FAIL, "controller", false],
    [OUT.FAIL, OUT.PASS, "provA", true],
    [OUT.FAIL, OUT.PPO, "provA", false],
  ];
  for (const [v1, v2, who, burn] of cases) {
    const { jobId } = await openJob(ctx, over);
    const s = await submit(ctx, jobId, acct.provA, `ap-${v1}-${v2}`);
    await tallySub(ctx, s, v1);
    const before = await owed(ctx, acct[who]);
    const arc = await E(ctx, acct[who], "appeal", [s.subId]);
    const r2 = events(arc, "Appealed")[0].args.roundId;
    const m2 = await mround(ctx, r2);
    assert.equal(m2[2], 3, "appeal k");
    assert.equal(m2[3], (R + 2n) / 3n, "appeal lockPerSeat = ceil(reward/3)");
    // 4 of 5 agree, the fifth seat refunds one fee to the appellant.
    await setResult(ctx, r2, v2, [acct.v1, acct.v2, acct.v3, acct.stranger], [acct.alt]);
    const tr = await E(ctx, acct.stranger, "tallyAppeal", [s.subId]);
    assert.equal(events(tr, "AppealTallied")[0].args.overturned, true);
    const m1 = await mround(ctx, s.roundId);
    assert.equal(m1[18], 4n * F, "restitution cap = fees credited to the appeal majority");
    assert.equal(await r(ctx.panel, A.panel, "slashBurn", [s.roundId]), burn);
    // Appellant: paid 5F + AB, got 1F refund + AB back, plus at most 4F restitution: never ahead.
    assert.equal(await owed(ctx, acct[who]) - before, F + AB, "bond and the unused seat back");
    await conserve(ctx, `appeal ${v1}->${v2}`);
  }
  // A 3-of-5 appeal majority overturns.
  const { jobId } = await openJob(ctx, over);
  const s = await submit(ctx, jobId, acct.provB, "three");
  await tallySub(ctx, s, OUT.PASS);
  const arc = await E(ctx, acct.controller, "appeal", [s.subId]);
  const r2 = events(arc, "Appealed")[0].args.roundId;
  await setResult(ctx, r2, OUT.FAIL, [acct.v1, acct.v2, acct.v3], [acct.alt, acct.stranger]);
  const tr = await E(ctx, acct.stranger, "tallyAppeal", [s.subId]);
  assert.equal(events(tr, "AppealTallied")[0].args.overturned, true);
  assert.equal((await mround(ctx, s.roundId))[18], 3n * F);
  await conserve(ctx, "3 of 5");
});

test("R-escrow-hidden-end: after a hidden-test FAIL, expiry and cancel hold the testsBond until the buyer reveals, else it is forfeited", async () => {
  // Regression for game-theory-r2-05.
  const ctx = await fresh();
  const salt = keccak256(toHex("salt"));
  const bundle = keccak256(toHex("bundle sha256"));
  const hidden = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [salt, bundle]));
  const over = { testsBond: TB, hiddenTestsHash: hidden, refundTo: acct.refundTo };
  const failOne = async (jobId, prov, seed) => {
    const s = await submit(ctx, jobId, prov, seed);
    await tallySub(ctx, s, OUT.FAIL);
    await node.increaseTime(W.challenge);
    await E(ctx, acct.stranger, "finalizeFail", [s.subId]);
    return s;
  };
  const expire = async (jobId) => {
    const { deadline } = await job(ctx, jobId);
    const now = await node.now();
    if (now <= deadline) await node.increaseTime(Number(deadline - now) + 1);
    return E(ctx, acct.stranger, "refundExpired", [jobId]);
  };

  // (a) Expired after a FAIL: reward back, testsBond held; reveal returns it.
  const { jobId: j1 } = await openJob(ctx, over);
  await failOne(j1, acct.provA, "a");
  const ref0 = await owed(ctx, acct.refundTo);
  await expire(j1);
  assert.equal(await owed(ctx, acct.refundTo) - ref0, R, "only the reward is refunded");
  assert.equal((await job(ctx, j1)).testsSettled, false);
  await conserve(ctx, "expired held");
  await assert.rejects(E(ctx, acct.stranger, "forfeitTestsBond", [j1]), /TooEarly/);
  await E(ctx, acct.buyer, "revealHiddenTests", [j1, salt, bundle, "bafkreibundle"]);
  assert.equal(await owed(ctx, acct.refundTo) - ref0, R + TB);
  await conserve(ctx, "expired revealed");

  // (b) Cancelled after a FAIL, never revealed: forfeited to the failed provider.
  const { jobId: j2 } = await openJob(ctx, over);
  await E(ctx, acct.buyer, "requestCancel", [j2]);
  const f = await failOne(j2, acct.provB, "b");
  await node.increaseTime(2 * DAY);
  const pB = await owed(ctx, acct.provB);
  await E(ctx, acct.stranger, "finalizeCancel", [j2]);
  await conserve(ctx, "cancel held");
  await node.increaseTime(3 * DAY + 1);
  await assert.rejects(E(ctx, acct.buyer, "revealHiddenTests", [j2, salt, bundle, "x"]), /TooLate/);
  await E(ctx, acct.stranger, "forfeitTestsBond", [j2]);
  assert.equal(await owed(ctx, acct.provB) - pB, TB, `testsBond to the provider of sub ${f.subId}`);
  const bs = await r(ctx.ledger, A.ledger, "buyer", [pad(acct.buyer.toLowerCase())]);
  assert.equal(bs.testsUnrevealed, 1n);
  await conserve(ctx, "cancel forfeited");

  // (c) Expired with no failed submission: everything back at once.
  const { jobId: j3 } = await openJob(ctx, over);
  const ref3 = await owed(ctx, acct.refundTo);
  await expire(j3);
  assert.equal(await owed(ctx, acct.refundTo) - ref3, R + TB);
  await assert.rejects(E(ctx, acct.stranger, "forfeitTestsBond", [j3]), /BadStatus/);
  await conserve(ctx, "expired clean");
  await drainAll(ctx);
  await assertDrained(node.publicClient, { holder: ctx.escrow, asset: ctx.asset });
});

test("R-dapp-claimwindow-sdk: sdk claimWindow matches the escrow's head and max(claimDeadline, scanAt + claim) window", async () => {
  // Regression for dapp-decentral-r2-01 (workers used sub.claimDeadline).
  const { claimWindow } = await import("../sdk/contracts.mjs");
  const ctx = await fresh();
  const esc = { address: ctx.escrow, abi: A.escrow.abi };
  const win = (id) => claimWindow(node.publicClient, esc, id);
  const { jobId } = await openJob(ctx, { refundTo: acct.refundTo });
  const s1 = await submit(ctx, jobId, acct.provA);
  const s2 = await submit(ctx, jobId, acct.provB);
  await tallySub(ctx, s1, OUT.FAIL);
  await tallySub(ctx, s2, OUT.PASS);
  await node.increaseTime(W.challenge - 5);
  const arc = await E(ctx, acct.provA, "appeal", [s1.subId]);
  const r2 = events(arc, "Appealed")[0].args.roundId;
  await node.increaseTime(W.claim + 60);
  let w2 = await win(s2.subId);
  assert.equal(w2.isHead, false, "s1 is still live");
  assert.equal(w2.head, s1.subId);
  await setResult(ctx, r2, OUT.FAIL, [acct.v1, acct.v2, acct.v3], [acct.alt, acct.stranger]);
  const rc = await E(ctx, acct.stranger, "tallyAppeal", [s1.subId]);
  const t = (await node.publicClient.getBlock({ blockNumber: rc.blockNumber })).timestamp;
  w2 = await win(s2.subId);
  const sv = await sub(ctx, s2.subId);
  assert.equal(w2.isHead, true);
  assert.equal(w2.behind, 1);
  assert.equal(w2.claimBy, t + BigInt(W.claim));
  assert.ok(w2.claimBy > sv.claimDeadline, "the window outlives the stale claimDeadline");
  // The chain agrees: too early to lapse, claimable until claimBy.
  await assert.rejects(E(ctx, acct.stranger, "reopenUnclaimed", [s2.subId]), /TooEarly/);
  await E(ctx, acct.provB, "claim", [s2.subId, s2.key]);
  await conserve(ctx, "sdk claimWindow");
});
