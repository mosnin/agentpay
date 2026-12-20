// Full-stack integration (build unit U4): the real BondRegistry, VerifierPanel,
// ReputationLedger and PassEscrow, the real RelaySink and HiringGrants, and the
// vendored agenteconomy Relay and AgentInference, all wired by the real
// deploy.mjs. ETH asset. Votes are driven directly with SDK commit hashes.
// LOCAL ANVIL ONLY (port 18551 unless PASSPAY_TEST_PORT_INTEGRATION is set).
// UNAUDITED / TESTNET ONLY.
//
// I1 happy path, then withdrawToRelay raises Relay credit and AgentInference
//    available by the owner's split.
// I2 a buyer appeal overturned 4 of 5: the R1 majority pays the buyer the
//    appeal fees it lost (capped restitution, README Deviations) in the
//    registry ledger, the rest of each PASS->FAIL lock is burned to the sink
//    (review fixes round 2), and the job stays Open.
// I3 a RevertingSink deployment: withdrawToRelay restores owed.
// I4 non-reveal slash and NO_QUORUM refunds end to end.
// I5 conservation on escrow, registry and grants at every step, and every
//    balance is zero after all parties withdraw and unbond.
// I6 deploy.mjs wiring asserts pass with sink and grants, and mis-ordered
//    deploys or miswired addresses are detected.
//
// Deviation (README, U4): the spec says 7 verifiers. An appeal committee of 5
// must exclude the 3 round-1 members, so 7 verifiers leave only 4 eligible and
// the appeal round could never draw. The suite registers 8.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { decodeEventLog, getAddress, keccak256, parseEther, toHex } from "viem";
import { startAnvil } from "./lib/anvil.mjs";
import { ensureBuilt, load } from "./lib/build.mjs";
import { assertConservation } from "./lib/assert-conservation.mjs";
import {
  DEFAULT_PARAMS,
  checkRelayConfig,
  checkWiring,
  deployProtocol,
  fileArtifacts,
  planDeployment,
} from "../scripts/deploy.mjs";
import { commitHash, newSalt, VERDICT, OUTCOME } from "../sdk/verdict.mjs";
import { keyCommit, newKey } from "../sdk/seal.mjs";
import { drawArgs } from "../sdk/contracts.mjs";

// Non-reveal slashes go to the panel's unspendable sink (README Deviations).
const SINK = "0x000000000000000000000000000000000000dEaD";
import { agentBalances, createAgent, deployRelayStack, jobCost, jobParams } from "./lib/relay.mjs";

const N_VERIFIERS = 8;
const PARAMS = { ...DEFAULT_PARAMS, minPool: 5n };
const STAKE = parseEther("1");
const JOB = { Baseline: 1, Open: 2, Completed: 3 };
const SUB = { Passed: 3, Failed: 4, Appealed: 5, Claimed: 6, FailedFinal: 8, Inconclusive: 9 };
const TERMINAL = new Set([6, 7, 8, 9]);

let node;
let relayStack;
let A;
const acct = {};

before(async () => {
  ensureBuilt();
  A = Object.fromEntries(
    ["BondRegistry", "VerifierPanel", "ReputationLedger", "PassEscrow", "RelaySink", "HiringGrants", "RevertingSink"].map(
      (n) => [n, load(n)],
    ),
  );
  node = await startAnvil({ name: "integration" });
  const a = node.accounts;
  Object.assign(acct, {
    deployer: a[0],
    buyer: a[1],
    provider: a[2],
    grantOwner: a[3],
    delegate: a[4],
    verifiers: a.slice(5, 5 + N_VERIFIERS),
    keeper: a[5 + N_VERIFIERS],
  });
  relayStack = await deployRelayStack(node);
});

after(async () => {
  await node?.stop();
});

// ------------------------------------------------------------------ helpers

const rd = (c, functionName, args = []) => node.read({ ...c, functionName, args });
const bal = (address) => node.publicClient.getBalance({ address });

/** Deploy a fresh stack, link the provider to a new Relay agent, register 8 verifiers. */
async function setup({ revertingSink = false } = {}) {
  const base = fileArtifacts();
  const artifacts = revertingSink ? Object.assign((n) => base(n === "RelaySink" ? "RevertingSink" : n), { dir: base.dir }) : base;
  const res = await deployProtocol({
    publicClient: node.publicClient,
    walletClient: node.wallet(0),
    relay: relayStack.relay,
    inference: relayStack.inference,
    sink: true,
    grants: true,
    params: PARAMS,
    artifacts,
  });
  assert.deepEqual(res.skippedChecks, []);
  const ad = res.addresses;
  const ctx = {
    res,
    registry: { address: ad.registry, abi: A.BondRegistry.abi },
    panel: { address: ad.panel, abi: A.VerifierPanel.abi },
    ledger: { address: ad.ledger, abi: A.ReputationLedger.abi },
    escrow: { address: ad.escrow, abi: A.PassEscrow.abi },
    sink: { address: ad.sink, abi: (revertingSink ? A.RevertingSink : A.RelaySink).abi },
    grants: { address: ad.grants, abi: A.HiringGrants.abi },
  };
  ctx.agentId = await createAgent(node, relayStack, acct.provider, "provider-agent");
  await node.write(acct.provider, {
    ...ctx.registry,
    functionName: "register",
    args: [1, toHex(1n, { size: 32 }), "ipfs://provider", ctx.agentId],
    value: STAKE,
  });
  assert.equal(await rd(ctx.registry, "relayAgentOf", [acct.provider]), ctx.agentId);
  for (const [i, v] of acct.verifiers.entries())
    await node.write(v, {
      ...ctx.registry,
      functionName: "register",
      args: [2, toHex(BigInt(100 + i), { size: 32 }), "", 0n],
      value: STAKE,
    });
  assert.equal(await rd(ctx.registry, "verifierCount"), BigInt(N_VERIFIERS));
  return ctx;
}

/**
 * Draw a round and drive every member's vote. plan(i, member) returns a
 * verdict number, "silent" (commit, never reveal) or "absent" (never commit).
 */
async function vote(ctx, roundId, plan, expectN = 3) {
  await node.mine(3);
  await node.write(acct.keeper, { ...ctx.panel, functionName: "draw", args: await drawArgs(node.publicClient, ctx.panel, roundId) });
  const info = await rd(ctx.panel, "roundInfo", [roundId]);
  assert.equal(info[0], 1, "round is Voting after draw");
  const members = info[5].map((m) => getAddress(m));
  assert.equal(members.length, expectN);
  const vs = acct.verifiers.map((x) => getAddress(x));
  for (const m of members) assert.ok(vs.includes(m), `${m} is a registered verifier`);
  const rh = keccak256(toHex(`result-${roundId}`));
  const choice = members.map((m, i) => plan(i, m));
  const salts = members.map(() => newSalt());
  for (const [i, m] of members.entries()) {
    if (choice[i] === "absent") continue;
    const v = choice[i] === "silent" ? VERDICT.PASS : choice[i];
    await node.write(m, { ...ctx.panel, functionName: "commitVote", args: [roundId, commitHash(roundId, m, v, rh, salts[i])] });
  }
  await node.increaseTime(601);
  for (const [i, m] of members.entries()) {
    if (typeof choice[i] !== "number") continue;
    await node.write(m, { ...ctx.panel, functionName: "revealVote", args: [roundId, choice[i], rh, salts[i]] });
  }
  await node.increaseTime(601);
  return { members, choice };
}

/** Post a job directly from `from`, run the baseline to FAIL; returns jobId. */
async function postOpenJob(ctx, from = acct.buyer, over = {}) {
  const p = await jobParams(node, over);
  await node.write(from, { ...ctx.escrow, functionName: "postJob", args: [p], value: jobCost(p) });
  const jobId = await rd(ctx.escrow, "jobCount");
  await baselineFail(ctx, jobId);
  return { jobId, p };
}

async function baselineFail(ctx, jobId) {
  const j = await rd(ctx.escrow, "job", [jobId]);
  const r = await vote(ctx, j.baselineRound, () => VERDICT.FAIL);
  await node.write(acct.keeper, { ...ctx.escrow, functionName: "tallyBaseline", args: [jobId] });
  assert.equal((await rd(ctx.escrow, "job", [jobId])).status, JOB.Open, "Open after a baseline FAIL");
  return r;
}

async function submit(ctx, jobId, p) {
  const K = newKey();
  await node.write(acct.provider, {
    ...ctx.escrow,
    functionName: "submit",
    args: [jobId, keccak256(toHex(`ct-${jobId}`)), keyCommit(K), "bafkrei-patch"],
    value: 3n * p.verifierFee + p.claimBond,
  });
  const subId = await rd(ctx.escrow, "subCount");
  const s = await rd(ctx.escrow, "sub", [subId]);
  return { subId, K, round1: s.round1 };
}

/** post, baseline FAIL, submit, 3 PASS reveals, tally, challenge, claim. */
async function happyPath(ctx, plan = () => VERDICT.PASS) {
  const { jobId, p } = await postOpenJob(ctx);
  const { subId, K, round1 } = await submit(ctx, jobId, p);
  const r1 = await vote(ctx, round1, plan);
  await node.write(acct.keeper, { ...ctx.escrow, functionName: "tally", args: [subId] });
  assert.equal((await rd(ctx.escrow, "sub", [subId])).status, SUB.Passed);
  await node.increaseTime(p.windows.challenge + 1);
  await node.write(acct.provider, { ...ctx.escrow, functionName: "claim", args: [subId, toHex(K)] });
  assert.equal((await rd(ctx.escrow, "job", [jobId])).status, JOB.Completed);
  assert.equal((await rd(ctx.escrow, "sub", [subId])).status, SUB.Claimed);
  return { jobId, subId, p, r1 };
}

function everyone() {
  return [acct.deployer, acct.buyer, acct.provider, acct.grantOwner, acct.delegate, acct.keeper, ...acct.verifiers].map(
    (x) => getAddress(x),
  );
}

/** Escrow liabilities folded from every job and submission (same fold as escrow.test.mjs). */
async function escrowLiabilities(ctx) {
  const jobCount = await rd(ctx.escrow, "jobCount");
  const subCount = await rd(ctx.escrow, "subCount");
  let held = 0n;
  let seatFees = 0n;
  let claimBonds = 0n;
  let appealBonds = 0n;
  const jobs = {};
  for (let i = 1n; i <= jobCount; i++) {
    const j = await rd(ctx.escrow, "job", [i]);
    jobs[i] = j;
    if (j.status === JOB.Baseline) {
      held += j.reward + j.testsBond;
      seatFees += 3n * j.verifierFee;
    } else if (j.status === JOB.Open) held += j.reward + j.testsBond;
    else if (j.status === JOB.Completed && !j.testsSettled) held += j.testsBond;
  }
  for (let i = 1n; i <= subCount; i++) {
    const s = await rd(ctx.escrow, "sub", [i]);
    const j = jobs[s.jobId];
    seatFees += s.feesHeld;
    if (!TERMINAL.has(s.status)) claimBonds += j.claimBond;
    if (s.status === SUB.Appealed) appealBonds += j.appealBond;
  }
  let owed = 0n;
  for (const a of everyone()) owed += await rd(ctx.escrow, "owed", [a]);
  return { owed, jobFunds: held, seatFees, claimBonds, appealBonds };
}

/** Assert conservation on escrow, registry, grants and the (stateless) sink. */
async function conserveAll(ctx, label) {
  await assertConservation(node.publicClient, {
    holder: ctx.escrow.address,
    parts: await escrowLiabilities(ctx),
    label: `escrow conservation (${label})`,
  });

  let stake = 0n;
  let unbonding = 0n;
  let owed = 0n;
  for (const a of everyone()) {
    const m = await rd(ctx.registry, "member", [a]);
    stake += m[5];
    unbonding += m[7];
    assert.ok(m[6] <= m[5], `${label}: locked <= stake for ${a}`);
    owed += await rd(ctx.registry, "owed", [a]);
  }
  owed += await rd(ctx.registry, "owed", [SINK]);
  assert.equal(await rd(ctx.registry, "totalStake"), stake, `${label}: registry totalStake`);
  assert.equal(await rd(ctx.registry, "totalUnbonding"), unbonding, `${label}: registry totalUnbonding`);
  assert.equal(await rd(ctx.registry, "totalOwed"), owed, `${label}: registry totalOwed`);
  await assertConservation(node.publicClient, {
    holder: ctx.registry.address,
    parts: { stake, unbonding, owed },
    label: `registry conservation (${label})`,
  });

  const n = await rd(ctx.grants, "grantCount");
  let remaining = 0n;
  for (let i = 1n; i <= n; i++) remaining += (await rd(ctx.grants, "grant", [i])).remaining;
  let gOwed = 0n;
  for (const a of everyone()) gOwed += await rd(ctx.grants, "owed", [a]);
  await assertConservation(node.publicClient, {
    holder: ctx.grants.address,
    parts: { remaining, owed: gOwed },
    label: `grants conservation (${label})`,
  });
  assert.equal(await bal(ctx.sink.address), 0n, `${label}: sink holds nothing`);
}

function eventsOf(receipt, abi, address) {
  const out = [];
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== getAddress(address)) continue;
    try {
      out.push(decodeEventLog({ abi, data: log.data, topics: log.topics }));
    } catch {
      // not in this ABI
    }
  }
  return out;
}

// -------------------------------------------------------------------- tests

test("I1 happy path, then withdrawToRelay funds the provider's Relay agent by its split", async () => {
  const ctx = await setup();
  const { r1, p } = await happyPath(ctx);
  const fee = p.verifierFee;
  const owed = await rd(ctx.escrow, "owed", [acct.provider]);
  assert.equal(owed, p.reward + p.claimBond, "provider owed reward + claimBond");
  for (const m of r1.members) assert.ok((await rd(ctx.escrow, "owed", [m])) >= fee, "R1 seats earned a fee");
  assert.equal(await rd(ctx.ledger, "earned", [acct.provider]), p.reward);
  await conserveAll(ctx, "I1 after claim");

  // The Relay owner (the provider itself) sets a 30% purchasing split.
  await node.write(acct.provider, { ...ctx.sink, functionName: "setSplit", args: [ctx.agentId, 3000] });
  const before = await agentBalances(node, relayStack, ctx.agentId);
  const escrowBal = await bal(ctx.escrow.address);
  const rc = await node.write(acct.provider, { ...ctx.escrow, functionName: "withdrawToRelay" });
  const afterB = await agentBalances(node, relayStack, ctx.agentId);
  const purchasing = (owed * 3000n) / 10000n;
  assert.equal(afterB.credit - before.credit, owed - purchasing, "Relay credit rose by the operating share");
  assert.equal(afterB.available - before.available, purchasing, "AgentInference available rose by the purchasing share");
  assert.equal(await rd(ctx.escrow, "owed", [acct.provider]), 0n);
  assert.equal(escrowBal - (await bal(ctx.escrow.address)), owed);
  const routed = eventsOf(rc, A.RelaySink.abi, ctx.sink.address).find((e) => e.eventName === "Routed");
  assert.equal(routed.args.operating, owed - purchasing);
  assert.equal(routed.args.purchasing, purchasing);
  await conserveAll(ctx, "I1 after withdrawToRelay");

  // Without a Relay link or without owed, withdrawToRelay refuses.
  await assert.rejects(node.write(acct.buyer, { ...ctx.escrow, functionName: "withdrawToRelay" }), /NoRelay/);
  await assert.rejects(node.write(acct.provider, { ...ctx.escrow, functionName: "withdrawToRelay" }), /NothingOwed/);
});

test("I2 a buyer appeal overturned 4 of 5 makes the R1 majority repay the appeal fees to the buyer; the job stays Open", async () => {
  const ctx = await setup();
  const { jobId, p } = await postOpenJob(ctx);
  const { subId, round1 } = await submit(ctx, jobId, p);
  const r1 = await vote(ctx, round1, () => VERDICT.PASS);
  await node.write(acct.keeper, { ...ctx.escrow, functionName: "tally", args: [subId] });
  assert.equal((await rd(ctx.escrow, "sub", [subId])).status, SUB.Passed);

  const [, , , , lockR1] = await rd(ctx.panel, "roundParams", [round1]);
  const stakeBefore = {};
  for (const m of r1.members) stakeBefore[m] = (await rd(ctx.registry, "stakeOf", [m]))[0];

  await node.write(acct.buyer, { ...ctx.escrow, functionName: "appeal", args: [subId], value: p.appealBond + 5n * p.verifierFee });
  let s = await rd(ctx.escrow, "sub", [subId]);
  assert.equal(s.status, SUB.Appealed);
  await conserveAll(ctx, "I2 appealed");

  const r2 = await vote(ctx, s.round2, (i) => (i === 0 ? VERDICT.PASS : VERDICT.FAIL), 5);
  for (const m of r2.members) assert.ok(!r1.members.includes(m), "appeal committee is disjoint from R1");
  const buyerEscrowOwed0 = await rd(ctx.escrow, "owed", [acct.buyer]);
  const rc = await node.write(acct.keeper, { ...ctx.escrow, functionName: "tallyAppeal", args: [subId] });
  const ev = eventsOf(rc, A.PassEscrow.abi, ctx.escrow.address).find((e) => e.eventName === "AppealTallied");
  assert.equal(ev.args.outcome, OUTCOME.FAIL);
  assert.equal(ev.args.overturned, true);

  // The R1 majority repays the appeal fees the buyer lost (4 paid seats,
  // split over its 3 seats) in the registry ledger. A PASS->FAIL overturn is
  // provable (both rounds judged the same inputs), so the rest of each lock
  // is burned to the sink (review fixes round 2).
  const per = (4n * p.verifierFee) / 3n;
  assert.ok(per < lockR1);
  assert.equal(await rd(ctx.registry, "owed", [acct.buyer]), 3n * per);
  for (const m of r1.members) {
    const [stake, locked] = await rd(ctx.registry, "stakeOf", [m]);
    assert.equal(stake, stakeBefore[m] - lockR1, `R1 member ${m} lost its whole lock`);
    assert.equal(locked, 0n);
  }
  for (const m of r2.members) assert.equal((await rd(ctx.registry, "stakeOf", [m]))[1], 0n, "R2 locks released");
  // Appeal bond back plus the dissenting seat's fee.
  assert.equal((await rd(ctx.escrow, "owed", [acct.buyer])) - buyerEscrowOwed0, p.appealBond + p.verifierFee);
  s = await rd(ctx.escrow, "sub", [subId]);
  assert.equal(s.status, SUB.FailedFinal);
  assert.equal((await rd(ctx.escrow, "job", [jobId])).status, JOB.Open, "job stays Open for other providers");
  await conserveAll(ctx, "I2 after tallyAppeal");

  // The buyer withdraws the slash proceeds from the registry.
  const b0 = await bal(acct.keeper);
  await node.write(acct.buyer, { ...ctx.registry, functionName: "withdraw", args: [acct.keeper] });
  assert.equal((await bal(acct.keeper)) - b0, 3n * per);
  await conserveAll(ctx, "I2 after registry withdraw");
});

test("I3 a RevertingSink deployment: withdrawToRelay restores owed", async () => {
  const ctx = await setup({ revertingSink: true });
  assert.equal(getAddress(await rd(ctx.escrow, "relaySink")), ctx.res.addresses.sink);
  const { p } = await happyPath(ctx);
  const owed = await rd(ctx.escrow, "owed", [acct.provider]);
  assert.equal(owed, p.reward + p.claimBond);
  const escrowBal = await bal(ctx.escrow.address);
  const credit0 = await agentBalances(node, relayStack, ctx.agentId);
  const rc = await node.write(acct.provider, { ...ctx.escrow, functionName: "withdrawToRelay" });
  const evs = eventsOf(rc, A.PassEscrow.abi, ctx.escrow.address);
  const rf = evs.find((e) => e.eventName === "RouteFailed");
  assert.ok(rf, "RouteFailed emitted");
  assert.equal(rf.args.amount, owed);
  assert.ok(!evs.some((e) => e.eventName === "Withdrawn"), "no Withdrawn event on a failed route");
  assert.equal(await rd(ctx.escrow, "owed", [acct.provider]), owed, "owed restored");
  assert.equal(await bal(ctx.escrow.address), escrowBal, "no ETH left the escrow");
  assert.deepEqual(await agentBalances(node, relayStack, ctx.agentId), credit0);
  await conserveAll(ctx, "I3 after failed route");
  // The pull path still works.
  await node.write(acct.provider, { ...ctx.escrow, functionName: "withdraw", args: [acct.provider] });
  assert.equal(await rd(ctx.escrow, "owed", [acct.provider]), 0n);
  await conserveAll(ctx, "I3 after withdraw");
});

test("I4 a non-revealer is slashed and NO_QUORUM refunds the provider end to end", async () => {
  const ctx = await setup();
  const { jobId, p } = await postOpenJob(ctx);
  const { subId, round1 } = await submit(ctx, jobId, p);
  const [, payer, , , lock] = await rd(ctx.panel, "roundParams", [round1]);
  assert.equal(getAddress(payer), getAddress(acct.provider), "round 1 payer is the provider");
  const plan = [VERDICT.PASS, VERDICT.FAIL, "silent"];
  const r1 = await vote(ctx, round1, (i) => plan[i]);
  const [revA, revB, silent] = r1.members;
  const snap = {};
  for (const m of [...r1.members, getAddress(acct.provider)])
    snap[m] = { owed: await rd(ctx.escrow, "owed", [m]), stake: (await rd(ctx.registry, "stakeOf", [m]))[0] };

  await node.write(acct.keeper, { ...ctx.escrow, functionName: "tally", args: [subId] });
  const s = await rd(ctx.escrow, "sub", [subId]);
  assert.equal(s.status, SUB.Inconclusive);
  const info = await rd(ctx.panel, "roundInfo", [round1]);
  assert.equal(info[1], OUTCOME.NO_QUORUM);

  // Revealers each earn one fee; the silent seat's fee and the claimBond go back to the provider.
  for (const m of [revA, revB]) {
    assert.equal((await rd(ctx.escrow, "owed", [m])) - snap[m].owed, p.verifierFee, `revealer ${m} paid`);
    assert.equal((await rd(ctx.registry, "stakeOf", [m]))[0], snap[m].stake, `revealer ${m} not slashed`);
  }
  assert.equal((await rd(ctx.escrow, "owed", [silent])) - snap[silent].owed, 0n);
  const prov = getAddress(acct.provider);
  assert.equal((await rd(ctx.escrow, "owed", [prov])) - snap[prov].owed, p.verifierFee + p.claimBond);
  // The non-revealer lost its whole seat lock to the sink, not to the round
  // payer (the provider).
  assert.equal((await rd(ctx.registry, "stakeOf", [silent]))[0], snap[silent].stake - lock);
  assert.equal(await rd(ctx.registry, "owed", [prov]), 0n);
  assert.equal(await rd(ctx.registry, "owed", [SINK]), lock);
  for (const m of r1.members) assert.equal((await rd(ctx.registry, "stakeOf", [m]))[1], 0n, "all locks released");
  assert.equal((await rd(ctx.escrow, "job", [jobId])).status, JOB.Open, "the job stays Open");
  assert.equal(await rd(ctx.escrow, "capOf", [prov]) > 0n, true);
  await conserveAll(ctx, "I4 after NO_QUORUM");
});

test("I5 conservation at every step of a grant-funded job, and everything drains to zero", async () => {
  const ctx = await setup();
  await conserveAll(ctx, "I5 registered");

  // A Relay agent owner funds a grant; its delegate posts the job.
  const ownerAgent = await createAgent(node, relayStack, acct.grantOwner, "buyer-agent");
  const p = await jobParams(node);
  const cost = jobCost(p);
  const until = (await node.now()) + 30n * 86400n;
  await node.write(acct.grantOwner, {
    ...ctx.grants,
    functionName: "openGrant",
    args: [ownerAgent, acct.delegate, cost, until],
    value: cost + parseEther("0.5"),
  });
  const grantId = await rd(ctx.grants, "grantCount");
  await conserveAll(ctx, "I5 grant opened");
  await node.write(acct.delegate, { ...ctx.grants, functionName: "postJob", args: [grantId, p] });
  const jobId = await rd(ctx.escrow, "jobCount");
  const j = await rd(ctx.escrow, "job", [jobId]);
  assert.equal(getAddress(j.controller), getAddress(acct.delegate));
  assert.equal(getAddress(j.refundTo), getAddress(acct.grantOwner));
  await conserveAll(ctx, "I5 job posted");
  await baselineFail(ctx, jobId);
  await conserveAll(ctx, "I5 baseline FAIL");

  // Two PASS reveals and one silent member: PASS with a slash to the sink.
  const { subId, K, round1 } = await submit(ctx, jobId, p);
  await conserveAll(ctx, "I5 submitted");
  const plan = [VERDICT.PASS, VERDICT.PASS, "silent"];
  await vote(ctx, round1, (i) => plan[i]);
  await node.write(acct.keeper, { ...ctx.escrow, functionName: "tally", args: [subId] });
  assert.equal((await rd(ctx.escrow, "sub", [subId])).status, SUB.Passed);
  await conserveAll(ctx, "I5 tallied");
  await node.increaseTime(p.windows.challenge + 1);
  await node.write(acct.provider, { ...ctx.escrow, functionName: "claim", args: [subId, toHex(K)] });
  await conserveAll(ctx, "I5 claimed");

  // Provider routes its earnings into its Relay agent (50/50).
  await node.write(acct.provider, { ...ctx.sink, functionName: "setSplit", args: [ctx.agentId, 5000] });
  await node.write(acct.provider, { ...ctx.escrow, functionName: "withdrawToRelay" });
  await conserveAll(ctx, "I5 routed");

  // Every party withdraws from the escrow and the registry.
  for (const a of everyone()) {
    if ((await rd(ctx.escrow, "owed", [a])) > 0n) await node.write(a, { ...ctx.escrow, functionName: "withdraw", args: [a] });
    if ((await rd(ctx.registry, "owed", [a])) > 0n) await node.write(a, { ...ctx.registry, functionName: "withdraw", args: [a] });
  }
  await conserveAll(ctx, "I5 withdrawn");
  // The grant owner revokes the remainder.
  await node.write(acct.grantOwner, { ...ctx.grants, functionName: "revoke", args: [grantId] });
  await conserveAll(ctx, "I5 revoked");
  // Every member unbonds its whole stake and withdraws after the delay.
  for (const a of everyone()) {
    const [stake, locked] = await rd(ctx.registry, "stakeOf", [a]);
    assert.equal(locked, 0n, `nothing locked for ${a}`);
    if (stake > 0n) await node.write(a, { ...ctx.registry, functionName: "requestUnbond", args: [stake] });
  }
  await conserveAll(ctx, "I5 unbonding");
  assert.equal(await rd(ctx.registry, "verifierCount"), 0n);
  await node.increaseTime(7 * 86400 + 1);
  for (const a of everyone()) {
    const m = await rd(ctx.registry, "member", [a]);
    if (m[7] > 0n) await node.write(a, { ...ctx.registry, functionName: "withdrawUnbonded" });
  }
  await conserveAll(ctx, "I5 unbonded");

  // The registry keeps only the burned non-reveal slash owed to the sink.
  const burned = await rd(ctx.registry, "owed", [SINK]);
  assert.ok(burned > 0n, "the silent member's lock was burned");
  for (const [name, c] of Object.entries({ escrow: ctx.escrow, grants: ctx.grants, sink: ctx.sink }))
    assert.equal(await bal(c.address), 0n, `${name} holds nothing after everyone withdrew and unbonded`);
  assert.equal(await bal(ctx.registry.address), burned, "registry holds only the burned sink balance");
  assert.equal(await rd(ctx.registry, "totalStake"), 0n);
  assert.equal(await rd(ctx.registry, "totalUnbonding"), 0n);
  assert.equal(await rd(ctx.registry, "totalOwed"), burned);
  assert.equal(await rd(ctx.grants, "totalRemaining"), 0n);
  assert.equal(await rd(ctx.grants, "totalOwed"), 0n);
});

test("I6 deploy.mjs wiring asserts pass with sink and grants; mis-ordering and miswiring are detected", async () => {
  const common = {
    publicClient: node.publicClient,
    walletClient: node.wallet(0),
    relay: relayStack.relay,
    inference: relayStack.inference,
    sink: true,
    grants: true,
    params: PARAMS,
  };
  const deployer = node.accounts[0];
  const nonce = await node.publicClient.getTransactionCount({ address: deployer });
  const res = await deployProtocol(common);
  assert.deepEqual(res.skippedChecks, []);
  const plan = planDeployment({ deployer, nonce, sink: true, grants: true });
  for (const k of ["sink", "registry", "panel", "ledger", "escrow", "grants"])
    assert.equal(res.addresses[k], getAddress(plan[k]), `${k} at its predicted address`);
  assert.deepEqual(await checkWiring(node.publicClient, res.addresses), []);
  assert.deepEqual(
    await checkRelayConfig(node.publicClient, res.addresses, { relay: relayStack.relay, inference: relayStack.inference }),
    [],
  );
  assert.equal(getAddress(await rd({ address: res.addresses.escrow, abi: A.PassEscrow.abi }, "relaySink")), res.addresses.sink);
  assert.equal(Object.keys(res.network.codeHashes).length, 6);

  // Mis-ordered deploys are caught as nonce drift.
  await assert.rejects(
    deployProtocol({
      ...common,
      order: ["RelaySink", "BondRegistry", "VerifierPanel", "ReputationLedger", "HiringGrants", "PassEscrow"],
    }),
    /nonce drift/,
  );
  await assert.rejects(
    deployProtocol({
      ...common,
      order: ["BondRegistry", "RelaySink", "VerifierPanel", "ReputationLedger", "PassEscrow", "HiringGrants"],
    }),
    /nonce drift/,
  );

  // Miswired address sets are reported by the checks.
  const swapped = { ...res.addresses, panel: res.addresses.ledger, ledger: res.addresses.panel };
  assert.ok((await checkWiring(node.publicClient, swapped)).length > 0, "swapped panel and ledger detected");
  const wrongRelay = await checkRelayConfig(node.publicClient, res.addresses, {
    relay: relayStack.inference,
    inference: relayStack.inference,
  });
  assert.ok(wrongRelay.some((x) => x.startsWith("sink.relay()")));
  assert.ok(wrongRelay.some((x) => x.startsWith("grants.relay()")));
  const wrongEscrow = await checkRelayConfig(
    node.publicClient,
    { ...res.addresses, escrow: res.addresses.registry },
    { relay: relayStack.relay, inference: relayStack.inference },
  );
  assert.deepEqual(wrongEscrow.length, 1);
  assert.match(wrongEscrow[0], /^grants\.escrow\(\)/);
});
