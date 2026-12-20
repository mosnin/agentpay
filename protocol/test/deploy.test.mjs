// Integration of U2 (PassEscrow, ReputationLedger), U3 (BondRegistry,
// VerifierPanel) and U5 (SDK) through the real deploy.mjs. LOCAL ANVIL ONLY
// (an OS-assigned port unless PASSPAY_TEST_PORT_DEPLOY is set).
// UNAUDITED / TESTNET ONLY.
//
// 1. deployProtocol deploys the four real core contracts in the order
//    Registry, Panel, Ledger, Escrow with nonce-predicted wiring, runs every
//    wiring and config assertion (none skipped) and returns a network.json.
// 2. A mis-ordered deploy is caught as nonce drift.
// 3. A full happy path runs on the real contracts only: baseline FAIL, a
//    submission voted PASS by a drawn committee, challenge elapses, claim with
//    K, withdrawals. Votes use the SDK commitHash and keyCommit, and the SDK
//    indexer folds the logs into the same state the escrow reports.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { getAddress, keccak256, toHex, zeroAddress } from "viem";
import { startAnvil } from "./lib/anvil.mjs";
import { ensureBuilt, load, loadAbis } from "./lib/build.mjs";
import { DEFAULT_PARAMS, checkWiring, deployProtocol, planDeployment } from "../scripts/deploy.mjs";
import { commitHash, newSalt, VERDICT, OUTCOME } from "../sdk/verdict.mjs";
import { keyCommit, newKey } from "../sdk/seal.mjs";
import { buildSnapshot, foldState, verifySnapshot } from "../sdk/indexer.mjs";
import { checkAbiNames, drawArgs } from "../sdk/contracts.mjs";

let node;
let A;
const PARAMS = { ...DEFAULT_PARAMS, minPool: 3n, minVerifierStake: 10n ** 16n, minProviderStake: 10n ** 16n };

before(async () => {
  ensureBuilt();
  A = Object.fromEntries(
    ["BondRegistry", "VerifierPanel", "ReputationLedger", "PassEscrow"].map((n) => [n, load(n)]),
  );
  const port = process.env.PASSPAY_TEST_PORT_DEPLOY ? Number(process.env.PASSPAY_TEST_PORT_DEPLOY) : undefined;
  node = await startAnvil(port ? { port } : {});
});

after(async () => {
  await node?.stop();
});

const c = (addresses, role, name) => ({ address: addresses[role], abi: A[name].abi });

test("SDK name tables match every landed core contract", () => {
  assert.deepEqual(checkAbiNames(loadAbis()), {});
});

test("deployProtocol deploys the real core stack with all checks", async () => {
  const res = await deployProtocol({ publicClient: node.publicClient, walletClient: node.wallet(0), params: PARAMS });
  assert.deepEqual(res.skippedChecks, [], "no config check may be skipped for the real contracts");
  for (const k of ["registry", "panel", "ledger", "escrow"]) assert.equal(res.addresses[k], getAddress(res.plan[k]));
  assert.deepEqual(await checkWiring(node.publicClient, res.addresses), []);
  // Order: registry, panel, ledger, escrow on consecutive nonces.
  const nums = ["registry", "panel", "ledger", "escrow"].map((k) => res.receipts[k].blockNumber);
  for (let i = 1; i < nums.length; i++) assert.ok(nums[i] >= nums[i - 1]);
  assert.equal(res.network.chainId, 31337);
  assert.equal(res.network.unaudited, true);
  assert.equal(Object.keys(res.network.codeHashes).length, 4);
  const blk = await node.publicClient.getBlock({ blockNumber: BigInt(res.network.deploymentBlock) });
  assert.equal(blk.hash, res.network.deploymentBlockHash);
});

test("a mis-ordered deploy is rejected as nonce drift", async () => {
  await assert.rejects(
    deployProtocol({
      publicClient: node.publicClient,
      walletClient: node.wallet(0),
      params: PARAMS,
      order: ["VerifierPanel", "BondRegistry", "ReputationLedger", "PassEscrow"],
    }),
    /nonce drift/,
  );
  const deployer = node.accounts[0];
  const nonce = await node.publicClient.getTransactionCount({ address: deployer });
  const plan = planDeployment({ deployer, nonce });
  assert.equal(new Set(Object.values(plan)).size, 4);
});

test("happy path on the real contracts, folded by the SDK indexer", async () => {
  const { addresses, network } = await deployProtocol({
    publicClient: node.publicClient,
    walletClient: node.wallet(0),
    params: PARAMS,
  });
  const registry = c(addresses, "registry", "BondRegistry");
  const panel = c(addresses, "panel", "VerifierPanel");
  const escrow = c(addresses, "escrow", "PassEscrow");
  const ledger = c(addresses, "ledger", "ReputationLedger");
  const read = (x, functionName, args = []) => node.publicClient.readContract({ ...x, functionName, args });
  const acct = node.accounts;
  const buyer = acct[1];
  const provider = acct[2];
  // 8 verifiers: a submission round reserves an appeal panel (3 + 5 operators).
  const verifiers = [...acct.slice(3, 10), acct[11]];

  const stake = 10n ** 18n;
  await node.write(provider, { ...registry, functionName: "register", args: [1, toHex(1n, { size: 32 }), "", 0n], value: stake });
  for (const v of verifiers)
    await node.write(v, { ...registry, functionName: "register", args: [2, toHex(2n, { size: 32 }), "", 0n], value: stake });
  assert.equal(await read(registry, "verifierCount"), BigInt(verifiers.length));
  assert.equal(await read(registry, "isProvider", [provider]), true);

  const reward = 10n ** 17n;
  const fee = 10n ** 15n;
  const claimBond = 10n ** 15n;
  const appealBond = 10n ** 15n;
  const windows = { commit: 600, reveal: 600, challenge: 3600, claim: 3600 };
  const now = await node.now();
  const jobParams = {
    termsHash: keccak256(toHex("terms")),
    termsCID: "bafkrei-test",
    reward,
    verifierFee: fee,
    claimBond,
    appealBond,
    testsBond: 0n,
    hiddenTestsHash: `0x${"00".repeat(32)}`,
    deadline: now + 7n * 86400n,
    windows,
    controller: zeroAddress,
    refundTo: zeroAddress,
  };
  await node.write(buyer, { ...escrow, functionName: "postJob", args: [jobParams], value: reward + 3n * fee });
  const jobId = 1n;
  const job0 = await read(escrow, "job", [jobId]);

  // Run one committee round to completion with every member voting `verdict`.
  async function vote(roundId, verdict) {
    await node.mine(3);
    await node.write(acct[10], { ...panel, functionName: "draw", args: await drawArgs(node.publicClient, panel, roundId) });
    const info = await read(panel, "roundInfo", [roundId]);
    assert.equal(info[0], 1, "round is Voting after draw");
    const members = info[5];
    assert.equal(members.length, 3);
    for (const m of members) assert.ok(verifiers.map((x) => getAddress(x)).includes(getAddress(m)), `only registered verifiers sit: ${m} not in ${verifiers}`);
    const rh = keccak256(toHex(`result-${roundId}`));
    const salts = {};
    for (const m of members) {
      salts[m] = newSalt();
      await node.write(m, { ...panel, functionName: "commitVote", args: [roundId, commitHash(roundId, m, verdict, rh, salts[m])] });
    }
    await node.increaseTime(windows.commit + 1);
    for (const m of members) await node.write(m, { ...panel, functionName: "revealVote", args: [roundId, verdict, rh, salts[m]] });
    await node.increaseTime(windows.reveal + 1);
    return members;
  }

  const baseMembers = await vote(job0.baselineRound, VERDICT.FAIL);
  await node.write(acct[10], { ...escrow, functionName: "tallyBaseline", args: [jobId] });
  assert.equal((await read(escrow, "job", [jobId])).status, 2, "Open after a baseline FAIL");

  const K = newKey();
  const kc = keyCommit(K);
  await node.write(provider, {
    ...escrow,
    functionName: "submit",
    args: [jobId, keccak256(toHex("ciphertext")), kc, "bafkrei-patch"],
    value: 3n * fee + claimBond,
  });
  const subId = 1n;
  const sub0 = await read(escrow, "sub", [subId]);
  const r1Members = await vote(sub0.round1, VERDICT.PASS);
  await node.write(acct[10], { ...escrow, functionName: "tally", args: [subId] });
  let sub = await read(escrow, "sub", [subId]);
  assert.equal(sub.status, 3, "Passed");
  assert.equal(sub.verdict, OUTCOME.PASS);
  await assert.rejects(node.write(provider, { ...escrow, functionName: "claim", args: [subId, toHex(K)] }), /TooEarly/);
  await node.increaseTime(windows.challenge + 1);
  assert.equal(await read(escrow, "isFinalPass", [subId]), true);
  await node.write(provider, { ...escrow, functionName: "claim", args: [subId, toHex(K)] });
  assert.equal((await read(escrow, "job", [jobId])).status, 3, "Completed");

  // Pull payments: provider gets reward + claimBond; each seat earns one fee.
  assert.equal(await read(escrow, "owed", [provider]), reward + claimBond);
  const earners = [...baseMembers, ...r1Members].map((x) => getAddress(x));
  for (const v of new Set(earners)) {
    const seats = BigInt(earners.filter((x) => x === v).length);
    assert.equal(await read(escrow, "owed", [v]), seats * fee, `fees for ${v}`);
  }
  await node.write(provider, { ...escrow, functionName: "withdraw", args: [provider] });
  for (const v of new Set(earners)) await node.write(v, { ...escrow, functionName: "withdraw", args: [v] });
  assert.equal(await node.publicClient.getBalance({ address: escrow.address }), 0n, "escrow drained");

  // Locks are released, the ledger recorded the completion.
  for (const v of verifiers) {
    const [, locked] = await read(registry, "stakeOf", [v]);
    assert.equal(locked, 0n, `no stake left locked for ${v}`);
  }
  assert.equal(await read(ledger, "earned", [provider]), reward);

  // SDK indexer folds the same state from logs and the snapshot verifies.
  const snap = await buildSnapshot({ client: node.publicClient, network, abis: loadAbis() });
  assert.equal(snap.jobs[String(jobId)].status, "Completed");
  assert.equal(snap.jobs[String(jobId)].winner, String(subId));
  assert.equal(snap.subs[String(subId)].status, "Claimed");
  assert.equal(snap.subs[String(subId)].key, toHex(K));
  assert.ok(snap.scores.providers[provider.toLowerCase()], "provider has a trust report");
  assert.deepEqual(await verifySnapshot(node.publicClient, snap, { network, abis: loadAbis() }), { ok: true });
  // R-offchain-08: derived state is recomputed, so an edited score, job or
  // operator map is rejected even though the anchor and events are genuine.
  const forgedScore = structuredClone(snap);
  const pk = provider.toLowerCase();
  forgedScore.scores.providers[pk] = { ...forgedScore.scores.providers[pk], forged: 1 };
  for (const [k, v] of Object.entries(forgedScore.scores.providers[pk])) if (typeof v === "number") forgedScore.scores.providers[pk][k] = v + 7;
  const r1 = await verifySnapshot(node.publicClient, forgedScore, { network, abis: loadAbis() });
  assert.equal(r1.ok, false, "a forged score is rejected");
  assert.match(r1.reason, /scores does not match/);
  const forgedJob = structuredClone(snap);
  forgedJob.jobs[String(jobId)].status = "Open";
  assert.match((await verifySnapshot(node.publicClient, forgedJob, { network, abis: loadAbis() })).reason, /jobs does not match/);
});

test("indexer fold keeps FailedFinal when an appeal ends in FAIL", () => {
  // PassEscrow emits FailFinal and then AppealTallied in the same call.
  const ev = (eventName, args) => ({ eventName, args });
  const st = foldState([
    ev("JobPosted", { jobId: 1n, payer: zeroAddress, controller: zeroAddress, refundTo: zeroAddress }),
    ev("BaselineTallied", { jobId: 1n, outcome: OUTCOME.FAIL }),
    ev("Submitted", { subId: 1n, jobId: 1n, provider: zeroAddress, roundId: 2n, patchCID: "x" }),
    ev("Tallied", { subId: 1n, outcome: OUTCOME.PASS }),
    ev("Appealed", { subId: 1n, appellant: zeroAddress, roundId: 3n }),
    ev("FailFinal", { subId: 1n }),
    ev("AppealTallied", { subId: 1n, outcome: OUTCOME.FAIL, overturned: true }),
  ]);
  assert.equal(st.subs["1"].status, "FailedFinal");
  assert.equal(st.jobs["1"].status, "Open");
});
