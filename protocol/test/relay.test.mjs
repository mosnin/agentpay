// RelaySink and HiringGrants against the real vendored Relay and
// AgentInference (build unit U4). LOCAL ANVIL ONLY (port 18550 unless
// PASSPAY_TEST_PORT_RELAY is set). UNAUDITED / TESTNET ONLY.
//
// R1 setSplit: a non-owner reverts, the Relay owner succeeds.
// R2 route{value: 1 ether} with a 30% split: Relay credit +0.7, available +0.3.
// R3 route to an unknown agent reverts (both split paths).
// R4 HiringGrants: owner-only openGrant; delegate postJob within limits sets
//    controller = delegate and refundTo = Relay owner; above maxPerJob or
//    remaining reverts; after until reverts; revoke returns the remainder (or
//    credits owed when the transfer fails); balance == Σ remaining + Σ owed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { getAddress, parseEther } from "viem";
import { startAnvil } from "./lib/anvil.mjs";
import { ensureBuilt, load } from "./lib/build.mjs";
import { assertConservation } from "./lib/assert-conservation.mjs";
import { deployProtocol, DEFAULT_PARAMS } from "../scripts/deploy.mjs";
import { agentBalances, createAgent, deployRelayStack, jobCost, jobParams, replicatedTerms } from "./lib/relay.mjs";

let node;
let stack;
let proto;
let A;
const acct = {};

before(async () => {
  ensureBuilt();
  A = {
    RelaySink: load("RelaySink"),
    HiringGrants: load("HiringGrants"),
    PassEscrow: load("PassEscrow"),
    GrantOwnerProbe: load("GrantOwnerProbe"),
  };
  node = await startAnvil({ name: "relay" });
  const a = node.accounts;
  Object.assign(acct, { deployer: a[0], owner: a[1], stranger: a[2], delegate: a[3], owner2: a[4] });
  stack = await deployRelayStack(node);
  proto = await deployProtocol({
    publicClient: node.publicClient,
    walletClient: node.wallet(0),
    relay: stack.relay,
    inference: stack.inference,
    sink: true,
    grants: true,
    params: { ...DEFAULT_PARAMS, minPool: 3n },
  });
  assert.deepEqual(proto.skippedChecks, []);
});

after(async () => {
  await node?.stop();
});

const sink = () => ({ address: proto.addresses.sink, abi: A.RelaySink.abi });
const grants = () => ({ address: proto.addresses.grants, abi: A.HiringGrants.abi });
const escrow = () => ({ address: proto.addresses.escrow, abi: A.PassEscrow.abi });
const rd = (c, functionName, args = []) => node.read({ ...c, functionName, args });

test("R1 setSplit: only the Relay owner of the agent", async () => {
  const id = await createAgent(node, stack, acct.owner);
  await assert.rejects(
    node.write(acct.stranger, { ...sink(), functionName: "setSplit", args: [id, 3000] }),
    /NotOwner/,
  );
  await assert.rejects(node.write(acct.owner, { ...sink(), functionName: "setSplit", args: [id, 10001] }), /BadSplit/);
  await assert.rejects(node.write(acct.owner, { ...sink(), functionName: "setSplit", args: [999n, 1] }), /UnknownAgent/);
  await node.write(acct.owner, { ...sink(), functionName: "setSplit", args: [id, 3000] });
  assert.equal(await rd(sink(), "purchasingBps", [id]), 3000);
  assert.equal(getAddress(await rd(sink(), "relay")), getAddress(stack.relay));
  assert.equal(getAddress(await rd(sink(), "inference")), getAddress(stack.inference));
});

test("R2 route with a 30% split funds Relay credit and AgentInference purchasing credit", async () => {
  const id = await createAgent(node, stack, acct.owner);
  await node.write(acct.owner, { ...sink(), functionName: "setSplit", args: [id, 3000] });
  const before = await agentBalances(node, stack, id);
  await node.write(acct.stranger, { ...sink(), functionName: "route", args: [id], value: parseEther("1") });
  const afterB = await agentBalances(node, stack, id);
  assert.equal(afterB.credit - before.credit, parseEther("0.7"));
  assert.equal(afterB.available - before.available, parseEther("0.3"));
  assert.equal(await node.publicClient.getBalance({ address: proto.addresses.sink }), 0n, "sink holds nothing");

  // Edge splits: 0% all operating, 100% all purchasing.
  await node.write(acct.owner, { ...sink(), functionName: "setSplit", args: [id, 0] });
  await node.write(acct.stranger, { ...sink(), functionName: "route", args: [id], value: 1000n });
  await node.write(acct.owner, { ...sink(), functionName: "setSplit", args: [id, 10000] });
  await node.write(acct.stranger, { ...sink(), functionName: "route", args: [id], value: 500n });
  const end = await agentBalances(node, stack, id);
  assert.equal(end.credit - afterB.credit, 1000n);
  assert.equal(end.available - afterB.available, 500n);
  await assert.rejects(node.write(acct.stranger, { ...sink(), functionName: "route", args: [id], value: 0n }), /BadValue/);
});

test("R3 route to an unknown agent reverts", async () => {
  const unknown = (await rd({ address: stack.relay, abi: stack.A.Relay.abi }, "count")) + 100n;
  await assert.rejects(
    node.write(acct.stranger, { ...sink(), functionName: "route", args: [unknown], value: parseEther("1") }),
    /Invalid|revert/,
  );
  // The split of an unknown id cannot be set (R1), so it stays 0 and the whole
  // amount goes through Relay.fund, which reverts Invalid for an unknown agent.
  assert.equal(await node.publicClient.getBalance({ address: proto.addresses.sink }), 0n);
});

async function grantsConserve(label) {
  const g = grants();
  const n = await rd(g, "grantCount");
  let remaining = 0n;
  const owners = new Set();
  for (let i = 1n; i <= n; i++) {
    const x = await rd(g, "grant", [i]);
    remaining += x.remaining;
    owners.add(getAddress(x.owner));
  }
  let owed = 0n;
  for (const o of owners) owed += await rd(g, "owed", [o]);
  assert.equal(await rd(g, "totalRemaining"), remaining, `${label}: totalRemaining`);
  assert.equal(await rd(g, "totalOwed"), owed, `${label}: totalOwed`);
  await assertConservation(node.publicClient, {
    holder: g.address,
    parts: { remaining, owed },
    label: `grants conservation (${label})`,
  });
}

test("R4 HiringGrants limits, forced roles, revoke and conservation", async () => {
  const g = grants();
  const id = await createAgent(node, stack, acct.owner);
  const now = await node.now();
  const until = now + 86400n;
  const p = await jobParams(node);
  const cost = jobCost(p); // 0.103 ETH
  const maxPerJob = cost;
  const budget = cost * 2n + parseEther("0.05");

  await assert.rejects(
    node.write(acct.stranger, { ...g, functionName: "openGrant", args: [id, acct.delegate, maxPerJob, until], value: budget }),
    /NotOwner/,
  );
  await assert.rejects(
    node.write(acct.owner, { ...g, functionName: "openGrant", args: [999n, acct.delegate, maxPerJob, until], value: budget }),
    /UnknownAgent/,
  );
  await node.write(acct.owner, { ...g, functionName: "openGrant", args: [id, acct.delegate, maxPerJob, until], value: budget });
  const grantId = await rd(g, "grantCount");
  await grantsConserve("opened");

  // Only the delegate posts.
  await assert.rejects(node.write(acct.owner, { ...g, functionName: "postJob", args: [grantId, p] }), /NotDelegate/);
  await assert.rejects(node.write(acct.stranger, { ...g, functionName: "postJob", args: [grantId, p] }), /NotDelegate/);

  // Within limits, with attempted overrides of controller and refundTo.
  const sneaky = { ...p, controller: acct.stranger, refundTo: acct.stranger };
  await node.write(acct.delegate, { ...g, functionName: "postJob", args: [grantId, sneaky] });
  const jobId = await rd(escrow(), "jobCount");
  const job = await rd(escrow(), "job", [jobId]);
  assert.equal(getAddress(job.controller), getAddress(acct.delegate), "controller is the delegate");
  assert.equal(getAddress(job.refundTo), getAddress(acct.owner), "refundTo is the Relay owner");
  assert.equal(getAddress(job.payer), getAddress(g.address), "the grant contract paid");
  assert.equal(job.reward, p.reward);
  let gr = await rd(g, "grant", [grantId]);
  assert.equal(gr.remaining, budget - cost);
  await grantsConserve("after a job");

  // Above maxPerJob.
  const big = await jobParams(node, { reward: p.reward + 1n });
  await assert.rejects(node.write(acct.delegate, { ...g, functionName: "postJob", args: [grantId, big] }), /OverLimit/);
  // Above remaining: spend one more job, leaving 0.05 ETH < cost.
  await node.write(acct.delegate, { ...g, functionName: "postJob", args: [grantId, await jobParams(node)] });
  gr = await rd(g, "grant", [grantId]);
  assert.equal(gr.remaining, parseEther("0.05"));
  await assert.rejects(
    node.write(acct.delegate, { ...g, functionName: "postJob", args: [grantId, await jobParams(node)] }),
    /OverLimit/,
  );
  const small = await jobParams(node, { reward: parseEther("0.04") });
  // The delegate cannot raise its own limits: topUp is owner-only.
  await assert.rejects(
    node.write(acct.delegate, { ...g, functionName: "topUp", args: [grantId], value: parseEther("1") }),
    /NotOwner/,
  );
  await node.write(acct.owner, { ...g, functionName: "topUp", args: [grantId], value: parseEther("0.01") });
  await grantsConserve("topped up");

  // After until.
  await node.increaseTime(86400 + 1);
  await assert.rejects(node.write(acct.delegate, { ...g, functionName: "postJob", args: [grantId, small] }), /Expired/);

  // Revoke returns the remainder to the owner.
  await assert.rejects(node.write(acct.delegate, { ...g, functionName: "revoke", args: [grantId] }), /NotOwner/);
  const remaining = (await rd(g, "grant", [grantId])).remaining;
  assert.equal(remaining, parseEther("0.06"));
  const bal0 = await node.publicClient.getBalance({ address: acct.owner });
  const rc = await node.write(acct.owner, { ...g, functionName: "revoke", args: [grantId] });
  const bal1 = await node.publicClient.getBalance({ address: acct.owner });
  assert.equal(bal1 - bal0 + rc.gasUsed * rc.effectiveGasPrice, remaining, "owner got the remainder");
  gr = await rd(g, "grant", [grantId]);
  assert.equal(gr.closed, true);
  assert.equal(gr.remaining, 0n);
  await assert.rejects(node.write(acct.owner, { ...g, functionName: "revoke", args: [grantId] }), /Closed/);
  await grantsConserve("revoked");
});

test("R4b a revoke whose transfer fails is credited to owed[owner]", async () => {
  const g = grants();
  const probe = await node.deploy(A.GrantOwnerProbe, [], acct.owner2);
  const P = { address: probe, abi: A.GrantOwnerProbe.abi };
  const terms = replicatedTerms(stack.skill);
  await node.write(acct.owner2, { ...P, functionName: "createAgent", args: [stack.relay, terms], value: terms.executorFee });
  const agentId = await rd({ address: stack.relay, abi: stack.A.Relay.abi }, "count");
  const until = (await node.now()) + 86400n;
  await node.write(acct.owner2, {
    ...P,
    functionName: "openGrant",
    args: [g.address, agentId, acct.delegate, parseEther("1"), until],
    value: parseEther("0.2"),
  });
  const grantId = await rd(g, "grantCount");
  await node.write(acct.owner2, { ...P, functionName: "revoke", args: [g.address, grantId] });
  assert.equal(await rd(g, "owed", [probe]), parseEther("0.2"));
  await grantsConserve("revoke credited");
  // The owner withdraws its credit to any address.
  const bal0 = await node.publicClient.getBalance({ address: acct.stranger });
  await node.write(acct.owner2, { ...P, functionName: "withdraw", args: [g.address, acct.stranger] });
  assert.equal((await node.publicClient.getBalance({ address: acct.stranger })) - bal0, parseEther("0.2"));
  assert.equal(await rd(g, "owed", [probe]), 0n);
  await grantsConserve("withdrawn");
  await assert.rejects(node.write(acct.owner2, { ...P, functionName: "withdraw", args: [g.address, acct.stranger] }), /0x797dba54/); // NothingOwed() bubbled through the probe
  assert.equal(await node.publicClient.getBalance({ address: g.address }), 0n, "grants contract is empty");
});
