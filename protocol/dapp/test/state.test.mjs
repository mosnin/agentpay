// dApp state fold and action table. UNAUDITED / TESTNET ONLY.
//
// 1. A recorded event sequence (JobPosted, RoundOpened, Drawn, votes,
//    BaselineTallied, Submitted, Tallied, Completed, ...) captured from the
//    real contracts on local anvil (fixtures/recorded-events.json, regenerated
//    by record-events.mjs) is folded at every checkpoint, and the folded job and
//    submission states and the enabled actions per role and time are asserted.
// 2. The same scenario runs live on a fresh local anvil (OS-assigned port
//    unless PASSPAY_TEST_PORT_DAPP is set). At every checkpoint the fold must
//    equal the escrow's own job() and sub() views, and every offered action must
//    simulate successfully exactly when the table marks it enabled.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { deserialize } from "../src/lib/cache.mjs";
import {
  CONSTANTS, JOB_STATUS, OUTCOME, SUB_STATUS, displayStatus, filterJobs, foldEvents, isFinalPass, jobActions,
  jobSummary, poolSummary, rolesOf, roundActions,
} from "../src/lib/chain.mjs";
import { APPEAL_BOND, CLAIM_BOND, FEE, REWARD, WINDOWS } from "./lib/scenario.mjs";

const fixture = deserialize(fs.readFileSync(fileURLToPath(new URL("./fixtures/recorded-events.json", import.meta.url)), "utf8"));
const { buyer, provider, stranger } = fixture.people;

function at(name) {
  const cp = fixture.checkpoints.find((c) => c.name === name);
  assert.ok(cp, `checkpoint ${name}`);
  const events = fixture.events.filter((e) => BigInt(e.blockNumber) <= BigInt(cp.blockNumber));
  return { cp, state: foldEvents(events), ctx: (account) => ({ account, now: cp.now, blockNumber: cp.blockNumber }) };
}
const byKey = (list) => Object.fromEntries(list.map((a) => [a.key, a]));
const enabledKeys = (list) => list.filter((a) => a.enabled).map((a) => a.key).sort();

test("the fixture holds the recorded protocol sequence in chain order", () => {
  const names = fixture.events.map((e) => e.eventName);
  for (const n of ["JobPosted", "RoundOpened", "Drawn", "VoteCommitted", "VoteRevealed", "Resolved", "BaselineTallied", "Submitted", "Tallied", "Completed"])
    assert.ok(names.includes(n), `recorded ${n}`);
  const order = ["JobPosted", "BaselineTallied", "Submitted", "Tallied", "Completed"].map((n) => names.indexOf(n));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "lifecycle events are in order");
});

test("posted: Baseline job, draw not yet due, nothing for the buyer to do", () => {
  const { state, ctx, cp } = at("posted");
  const j = state.jobs["1"];
  assert.equal(j.status, "Baseline");
  assert.equal(j.reward, REWARD);
  assert.equal(j.verifierFee, FEE);
  assert.equal(j.claimBond, CLAIM_BOND);
  assert.deepEqual(j.windows, WINDOWS);
  assert.equal(j.controller, buyer, "controller defaults to the payer");
  assert.ok(j.baselineRound, "baseline round linked");
  assert.equal(state.rounds[j.baselineRound].kind, "baseline");
  assert.equal(state.rounds[j.baselineRound].anchorBlock, cp.blockNumber + CONSTANTS.DRAW_DELAY);
  const acts = byKey(jobActions(state, "1", ctx(stranger)));
  const draw = acts[`draw:${j.baselineRound}`];
  assert.ok(draw, "draw is offered to everyone");
  assert.equal(draw.enabled, false);
  assert.match(draw.reason, /anchor block/);
  assert.equal(acts.tallyBaseline.enabled, false);
  assert.equal(acts[`abandon:${j.baselineRound}`].enabled, false);
  assert.deepEqual(enabledKeys(jobActions(state, "1", ctx(buyer))), [], "no enabled action yet");
  assert.equal(jobSummary(state, "1", cp.now).baseline, "pending draw");
});

test("baseline: draw due after the anchor, tally only after the reveal window", () => {
  let { state, ctx } = at("baseline:drawable");
  const rid = state.jobs["1"].baselineRound;
  assert.deepEqual(enabledKeys(jobActions(state, "1", ctx(stranger))), [`draw:${rid}`]);

  ({ state, ctx } = at("baseline:committed"));
  const r = state.rounds[rid];
  assert.equal(r.status, "Voting");
  assert.equal(r.members.length, 3);
  assert.ok(Object.values(r.votes).every((v) => v.committed && !v.revealed));
  let acts = byKey(jobActions(state, "1", ctx(stranger)));
  assert.equal(acts[`draw:${rid}`], undefined, "no draw once drawn");
  assert.equal(acts.tallyBaseline.enabled, false);
  assert.match(acts.tallyBaseline.reason, /reveal window/);
  assert.equal(acts.tallyBaseline.opensAt, r.revealEnd + 1);
  assert.ok(rolesOf(state, "1", r.members[0]).has("member"));

  ({ state, ctx } = at("baseline:revealed"));
  assert.ok(Object.values(state.rounds[rid].votes).every((v) => v.revealed && v.verdict === OUTCOME.FAIL));
  acts = byKey(jobActions(state, "1", ctx(stranger)));
  assert.equal(acts.tallyBaseline.enabled, true, "anyone can tally after revealEnd");
  assert.equal(jobSummary(state, "1", ctx(stranger).now).baseline, "awaiting tally");
});

test("R-dapp-03: draw and reanchor are gated on the block the transaction lands in", () => {
  const { state } = at("baseline:drawable");
  const rid = state.jobs["1"].baselineRound;
  const r = state.rounds[rid];
  assert.ok(r.snapshot && r.snapshot.addrs.length === 8, "DrawSnapshot folded onto the round");
  const A = r.anchorBlock;
  const W = CONSTANTS.BLOCKHASH_WINDOW;
  const keys = (block) => byKey(roundActions(r, { now: 0, blockNumber: block }));
  // Head == anchor - 1: the next block is the anchor itself, so not yet.
  assert.equal(keys(A - 1)[`draw:${rid}`].enabled, false);
  // Head == anchor: the draw lands in anchor + 1 and can read its hash.
  assert.equal(keys(A)[`draw:${rid}`].enabled, true);
  assert.deepEqual(keys(A)[`draw:${rid}`].args, [BigInt(rid), r.snapshot.addrs, r.snapshot.free, r.snapshot.ops]);
  // Head == anchor + 255: the draw lands in anchor + 256, the last valid block.
  assert.equal(keys(A + W - 1)[`draw:${rid}`].enabled, true);
  assert.equal(keys(A + W - 1)[`reanchor:${rid}`], undefined);
  // Head == anchor + 256: the draw would land in anchor + 257 and revert.
  assert.equal(keys(A + W)[`draw:${rid}`], undefined, "no draw that would revert AnchorExpired");
  assert.ok(keys(A + W)[`reanchor:${rid}`], "reanchor is offered");
});

test("open: baseline FAIL opens the job; cancel is controller only, expiry is for anyone", () => {
  const { state, ctx } = at("open");
  const j = state.jobs["1"];
  assert.equal(j.status, "Open");
  assert.equal(j.baselineOutcome, OUTCOME.FAIL);
  assert.equal(state.rounds[j.baselineRound].outcome, OUTCOME.FAIL);
  const asBuyer = byKey(jobActions(state, "1", ctx(buyer)));
  const asStranger = byKey(jobActions(state, "1", ctx(stranger)));
  assert.equal(asBuyer.requestCancel.enabled, true);
  assert.equal(asStranger.requestCancel, undefined, "only the controller may request a cancel");
  assert.equal(asStranger.refundExpired.enabled, false);
  assert.match(asStranger.refundExpired.reason, /deadline/);
  assert.equal(asStranger.refundExpired.opensAt, j.deadline);
  assert.equal(asStranger.tallyBaseline, undefined);
  assert.equal(jobSummary(state, "1", ctx(buyer).now).baseline, "FAIL");
  assert.deepEqual(filterJobs(state, { status: "Open" }).map((x) => x.jobId), ["1"]);
  assert.deepEqual(filterJobs(state, { status: "Completed" }), []);
  assert.deepEqual(filterJobs(state, { min: (REWARD + 1n).toString() }), []);
  assert.deepEqual(filterJobs(state, { max: REWARD.toString(), deadline: "7d" }, ctx(buyer).now).length, 1);
});

test("submitted: the submission is Drawing, live, and the job keeps its expiry gate", () => {
  const { state, ctx } = at("submitted");
  const s = state.subs["1"];
  assert.equal(s.status, "Drawing");
  assert.equal(s.provider, provider);
  assert.equal(state.jobs["1"].liveSubs, 1);
  assert.equal(state.rounds[s.round1].kind, "submission");
  const acts = byKey(jobActions(state, "1", ctx(stranger)));
  assert.equal(acts["tally:1"].enabled, false);
  assert.equal(acts[`draw:${s.round1}`].enabled, false);
  assert.equal(displayStatus(s, state, ctx(stranger).now), "Drawing");
});

test("passed: challenge window gates the claim; the controller may appeal with the exact value", () => {
  const { state, ctx, cp } = at("passed");
  const s = state.subs["1"];
  assert.equal(s.status, "Passed");
  assert.equal(s.verdict, OUTCOME.PASS);
  const talliedAt = fixture.events.find((e) => e.eventName === "Tallied").timestamp;
  assert.equal(s.challengeEnd, talliedAt + WINDOWS.challenge);
  assert.equal(s.claimDeadline, s.challengeEnd + WINDOWS.claim);
  assert.equal(isFinalPass(s, cp.now), false);
  assert.equal(displayStatus(s, state, cp.now), "Passed (challenge open)");

  const asProvider = byKey(jobActions(state, "1", ctx(provider)));
  assert.equal(asProvider["claim:1"].enabled, false);
  assert.match(asProvider["claim:1"].reason, /challenge window/);
  assert.equal(asProvider["appeal:1"], undefined, "a provider cannot appeal its own PASS");

  const asBuyer = byKey(jobActions(state, "1", ctx(buyer)));
  assert.equal(asBuyer["appeal:1"].enabled, true);
  assert.equal(asBuyer["appeal:1"].value, 5n * FEE + APPEAL_BOND);
  assert.equal(asBuyer["claim:1"], undefined);

  const asStranger = byKey(jobActions(state, "1", ctx(stranger)));
  assert.equal(asStranger["reopenUnclaimed:1"].enabled, false);
  assert.equal(asStranger["claim:1"], undefined);
  assert.equal(asStranger["appeal:1"], undefined);
  assert.deepEqual(enabledKeys(jobActions(state, "1", ctx(stranger))), []);
});

test("final: after the challenge window only the provider can claim", () => {
  const { state, ctx, cp } = at("final");
  assert.equal(isFinalPass(state.subs["1"], cp.now), true);
  assert.deepEqual(enabledKeys(jobActions(state, "1", ctx(provider))), ["claim:1"]);
  const asBuyer = byKey(jobActions(state, "1", ctx(buyer)));
  assert.equal(asBuyer["appeal:1"].enabled, false);
  assert.match(asBuyer["appeal:1"].reason, /challenge window closed/);
  assert.equal(asBuyer["claim:1"], undefined);
  assert.equal(asBuyer.requestCancel.enabled, true);
});

test("completed: the key is public and anyone may decrypt; no write is left", () => {
  const { state, ctx } = at("completed");
  const j = state.jobs["1"];
  assert.equal(j.status, "Completed");
  assert.equal(j.winner, "1");
  assert.equal(j.liveSubs, 0);
  assert.equal(state.subs["1"].status, "Claimed");
  assert.equal(state.subs["1"].key, fixture.K);
  for (const who of [buyer, provider, stranger]) {
    const acts = jobActions(state, "1", ctx(who));
    assert.deepEqual(acts.map((a) => a.key), ["decrypt:1"]);
    assert.equal(acts[0].target, "local");
  }
  const ledger = state.ledger.map((e) => e.eventName);
  assert.ok(ledger.includes("ProviderOutcome") && ledger.includes("BuyerOutcome") && ledger.includes("VerifierOutcome"));
});

test("pool summary counts listed verifiers, operators and project-operated ones", () => {
  const { state } = at("completed");
  const v = Object.values(state.members).filter((m) => m.listed);
  assert.equal(v.length, 8, "round 1 needs 3 members plus an appeal reserve of 5");
  const p = poolSummary(state, { minPool: 3, projectOperated: new Set([v[0].address.toLowerCase()]) });
  assert.equal(p.count, 8);
  assert.equal(p.distinctOperators, 8);
  assert.equal(p.meetsMinPool, true);
  assert.equal(p.projectOperated, 1);
  assert.equal(p.totalStake, 8n * 10n ** 18n);
  assert.ok(v.every((m) => m.locked === 0n), "locks released after completion");
});

test("live: the fold equals the escrow views and the action table matches simulations", async (t) => {
  const { startAnvil } = await import("../../test/lib/anvil.mjs");
  const { ensureBuilt, loadAbis } = await import("../../test/lib/build.mjs");
  const { loadEvents, runScenario } = await import("./lib/scenario.mjs");
  ensureBuilt();
  const abis = loadAbis();
  const port = process.env.PASSPAY_TEST_PORT_DAPP ? Number(process.env.PASSPAY_TEST_PORT_DAPP) : undefined;
  const node = await startAnvil(port ? { port } : {});
  t.after(() => node.stop());
  let checked = 0;
  await runScenario(node, abis, async (name, c) => {
    const events = await loadEvents(node.publicClient, c.network, abis);
    const state = foldEvents(events);
    const job = await c.read(c.escrow, "job", [1n]).catch(() => null);
    if (job && job.payer !== "0x0000000000000000000000000000000000000000") {
      assert.equal(state.jobs["1"].status, JOB_STATUS[job.status], `${name}: job status`);
      assert.equal(state.jobs["1"].liveSubs, job.liveSubs, `${name}: liveSubs`);
      for (const sid of state.jobs["1"].subs) {
        const sub = await c.read(c.escrow, "sub", [BigInt(sid)]);
        const f = state.subs[sid];
        assert.equal(f.status, SUB_STATUS[sub.status], `${name}: sub ${sid} status`);
        assert.equal(BigInt(f.challengeEnd), sub.challengeEnd, `${name}: challengeEnd`);
        assert.equal(BigInt(f.claimDeadline), sub.claimDeadline, `${name}: claimDeadline`);
        assert.equal(isFinalPass(f, c.now), await c.read(c.escrow, "isFinalPass", [BigInt(sid)]), `${name}: isFinalPass`);
      }
    }
    const who = { controller: c.people.buyer, provider: c.people.provider, anyone: c.people.stranger };
    for (const [role, account] of Object.entries(who)) {
      for (const a of jobActions(state, "1", { account, now: c.now, blockNumber: c.blockNumber })) {
        if (a.target === "local" || a.fn === "shareTests" || a.fn === "revealHiddenTests") continue;
        const target = a.target === "panel" ? c.panel : c.escrow;
        const args = a.fn === "claim" ? [...a.args, c.K] : a.fn === "sealKey" ? [...a.args, []] : a.args;
        const ok = await c.node.publicClient
          .simulateContract({ ...target, functionName: a.fn, args, account, value: a.value || undefined })
          .then(() => true, () => false);
        assert.equal(ok, a.enabled, `${name}: ${a.key} as ${role} (${a.reason || "enabled"})`);
        checked++;
      }
    }
  });
  assert.ok(checked >= 20, `checked ${checked} offered actions against the contracts`);
});

test("R-dapp-r2-01: a later passed submission blocked by an earlier one keeps a full claim window from the moment it reaches the head", () => {
  // Regression for dapp-decentral-r2-01: the action table used the stale
  // claimDeadline instead of the escrow's max(claimDeadline, scanAt + claim)
  // and offered reopenUnclaimed for a submission that is not the head.
  const W = { commit: 600, reveal: 600, challenge: 3600, claim: 3600 };
  const B = "0x00000000000000000000000000000000000000b1";
  const P1 = "0x00000000000000000000000000000000000000a1";
  const P2 = "0x00000000000000000000000000000000000000a2";
  let block = 10n;
  const ev = (eventName, args, timestamp) => ({ eventName, args, timestamp, blockNumber: block++, logIndex: 0 });
  const T0 = 1_000_000;
  const events = [
    ev("JobPosted", { jobId: 1n, payer: B, controller: B, refundTo: B, termsHash: `0x${"11".repeat(32)}`, termsCID: "x", reward: 10n, verifierFee: 1n,
      claimBond: 2n, appealBond: 3n, testsBond: 0n, hiddenTestsHash: `0x${"00".repeat(32)}`, deadline: BigInt(T0 + 30 * 86400), windows: W }, T0),
    ev("RoundOpened", { roundId: 1n, subRef: (1n << 128n) - 1n + 1n, n: 3, k: 2, anchorBlock: 12n }, T0),
    ev("BaselineTallied", { jobId: 1n, outcome: OUTCOME.FAIL }, T0 + 100),
    ev("Submitted", { subId: 1n, jobId: 1n, provider: P1, ciphertextHash: `0x${"22".repeat(32)}`, keyCommit: `0x${"33".repeat(32)}`, patchCID: "p1", roundId: 2n }, T0 + 200),
    ev("Submitted", { subId: 2n, jobId: 1n, provider: P2, ciphertextHash: `0x${"44".repeat(32)}`, keyCommit: `0x${"55".repeat(32)}`, patchCID: "p2", roundId: 3n }, T0 + 210),
    ev("Tallied", { subId: 1n, outcome: OUTCOME.FAIL }, T0 + 2000),
    ev("Tallied", { subId: 2n, outcome: OUTCOME.PASS }, T0 + 2000),
    ev("Appealed", { subId: 1n, appellant: P1, roundId: 4n }, T0 + 5000),
  ];
  const claimDeadline = T0 + 2000 + W.challenge + W.claim;
  // s2's own claimDeadline passes while s1 is still under appeal.
  let state = foldEvents(events);
  let now = claimDeadline + 100;
  let acts = byKey(jobActions(state, "1", { account: P2, now, blockNumber: Number(block) }));
  assert.equal(acts["claim:2"].enabled, false);
  assert.match(acts["claim:2"].reason, /earlier submission/);
  assert.equal(acts["reopenUnclaimed:2"].enabled, false, "a submission that is not the head cannot be lapsed");
  // s1 becomes FailedFinal at T: s2 is the head with a window until T + claim.
  const T = claimDeadline + 500;
  events.push(ev("FailFinal", { subId: 1n }, T), ev("AppealTallied", { subId: 1n, outcome: OUTCOME.FAIL, overturned: false }, T));
  state = foldEvents(events);
  now = T + W.claim - 10;
  acts = byKey(jobActions(state, "1", { account: P2, now, blockNumber: Number(block) }));
  assert.equal(acts["claim:2"].enabled, true, acts["claim:2"].reason);
  assert.equal(acts["claim:2"].closesAt, T + W.claim);
  assert.equal(acts["reopenUnclaimed:2"].enabled, false);
  assert.equal(acts["reopenUnclaimed:2"].opensAt, T + W.claim + 1);
  now = T + W.claim + 1;
  acts = byKey(jobActions(state, "1", { account: P2, now, blockNumber: Number(block) }));
  assert.equal(acts["claim:2"].enabled, false);
  assert.equal(acts["reopenUnclaimed:2"].enabled, true);
});
