// U3 verification layer acceptance tests: BondRegistry + VerifierPanel,
// driven through MockEscrowCaller (deployed at the nonce-predicted escrow
// address by the real deploy.mjs) with MockLedger and MockRelayView.
// UNAUDITED. LOCAL ANVIL ONLY (port 18549 unless PASSPAY_TEST_PORT_VERIFICATION is set).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  getAddress,
  keccak256,
  parseEther,
  toHex,
  zeroAddress,
} from "viem";
import { startAnvil } from "./lib/anvil.mjs";
import { ensureBuilt, load } from "./lib/build.mjs";
import { assertConservation } from "./lib/assert-conservation.mjs";
import { checkVerificationConfig, deployProtocol, validateVerificationParams } from "../scripts/deploy.mjs";
import { drawArgs } from "../sdk/contracts.mjs";

const PASS = 1;
const FAIL = 2;
const PASS_PUBLIC_ONLY = 3;
const OUT_PASS = 1;
const OUT_NO_QUORUM = 5;
const OUT_NO_POOL = 6;
const ST_PENDING = 0;
const ST_VOTING = 1;
const ST_RESOLVED = 2;
const ST_NO_POOL = 3;
const ST_RELEASED = 4;
const VREP_MAJORITY = 1;
const VREP_MINORITY = 2;
const VREP_NON_REVEAL = 3;
const VREP_OVERTURNED = 4;
const ROLE_PROVIDER = 1;
const ROLE_VERIFIER = 2;
const DAY = 86_400;
const MAX_RUNTIME = 24_576;

const PARAMS = {
  minVerifierStake: parseEther("1"),
  minProviderStake: parseEther("1"),
  maxVerifiers: 128n,
  minPool: 5n,
  drawTimeout: BigInt(DAY),
};
const LOCK = parseEther("0.5");
// Non-reveal slashes are credited to this unspendable sink (README Deviations).
const SINK = "0x000000000000000000000000000000000000dEaD";
const COMMIT_W = 600;
const REVEAL_W = 600;

let node;
let A; // artifacts
let acct; // anvil accounts
let pc;

before(async () => {
  ensureBuilt();
  A = {
    BondRegistry: load("BondRegistry"),
    VerifierPanel: load("VerifierPanel"),
    MockLedger: load("MockLedger"),
    MockEscrowCaller: load("MockEscrowCaller"),
    MockRelayView: load("MockRelayView"),
    PassToken: load("PassToken"),
    FeeToken: load("FeeToken"),
  };
  node = await startAnvil({ name: "verification", accounts: 20 });
  pc = node.publicClient;
  acct = node.accounts;
  console.log("# local anvil only; contracts are UNAUDITED");
});

after(async () => {
  await node?.stop();
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const DEPLOYER = () => acct[0];
const PAYER = () => acct[18];
const STRANGER = () => acct[19];

function errText(e) {
  const parts = [];
  let cur = e;
  while (cur) {
    parts.push(cur.shortMessage, cur.message, cur.data?.errorName, cur.reason);
    cur = cur.cause;
  }
  return parts.filter(Boolean).join(" | ");
}

/** Simulate against the pending block (so block.number matches the real tx), then send. */
async function send(from, c, functionName, args = [], value) {
  const account = getAddress(from);
  const { request } = await pc.simulateContract({
    address: c.address, abi: c.abi, functionName, args, account, blockTag: "pending",
    ...(value !== undefined ? { value } : {}),
  });
  // Unlocked anvil account, or an impersonated address.
  const wallet = node.wallets[account] ?? createWalletClient({ account, chain: node.chain, transport: http(node.url) });
  const hash = await wallet.writeContract(request);
  const receipt = await pc.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", `${functionName} reverted`);
  return receipt;
}

async function expectRevert(from, c, functionName, args, errorName, value) {
  await assert.rejects(
    pc.simulateContract({
      address: c.address, abi: c.abi, functionName, args, account: getAddress(from), blockTag: "pending",
      ...(value !== undefined ? { value } : {}),
    }),
    (e) => {
      const t = errText(e);
      if (!t.includes(errorName)) assert.fail(`${functionName}: expected ${errorName}, got: ${t.slice(0, 400)}`);
      return true;
    },
  );
}

const read = (c, functionName, args = []) => pc.readContract({ address: c.address, abi: c.abi, functionName, args });

/** Deploy MockRelayView (from a non-deployer account) then the core stack through deploy.mjs. */
async function deployStack({ asset = zeroAddress, params = {}, relay = true } = {}) {
  const relayAddr = relay ? await node.deploy(A.MockRelayView, [], acct[17]) : zeroAddress;
  const artifacts = (name) =>
    ({
      BondRegistry: A.BondRegistry,
      VerifierPanel: A.VerifierPanel,
      ReputationLedger: A.MockLedger,
      PassEscrow: A.MockEscrowCaller,
    })[name] ?? null;
  const p = { ...PARAMS, ...params };
  const res = await deployProtocol({
    publicClient: pc,
    walletClient: node.wallet(0),
    asset,
    relay: relayAddr,
    params: p,
    artifacts,
  });
  const ad = res.addresses;
  const ctx = {
    asset,
    params: p,
    addresses: ad,
    registry: { address: ad.registry, abi: A.BondRegistry.abi },
    panel: { address: ad.panel, abi: A.VerifierPanel.abi },
    ledger: { address: ad.ledger, abi: A.MockLedger.abi },
    // Panel and registry errors bubble up through the mock escrow.
    escrow: { address: ad.escrow, abi: [...A.MockEscrowCaller.abi, ...A.VerifierPanel.abi.filter((x) => x.type === "error"), ...A.BondRegistry.abi.filter((x) => x.type === "error" && !A.VerifierPanel.abi.some((y) => y.type === "error" && y.name === x.name))] },
    relay: { address: relayAddr, abi: A.MockRelayView.abi },
  };
  return ctx;
}

const opOf = (addr) => `0x${getAddress(addr).slice(2).toLowerCase().padStart(64, "0")}`;

async function registerVerifier(ctx, who, stake, { roles = ROLE_VERIFIER, relayId = 0n, key } = {}) {
  const encKey = key ?? keccak256(toHex(`enc:${who}`));
  await send(who, ctx.registry, "register", [roles, encKey, `ipfs://meta-${who.slice(2, 8)}`, relayId], stake);
}

async function openRound(ctx, { subRef = 1n, n = 3, k = 2, lock = LOCK, payer = PAYER(), excludeOps = [], excludeRound = 0n,
  commitW = COMMIT_W, revealW = REVEAL_W, reserve = 0 } = {}) {
  const receipt = await send(STRANGER(), ctx.escrow, "openRound", [subRef, n, k, lock, payer, excludeOps, excludeRound, commitW, revealW, reserve]);
  const id = await read(ctx.panel, "roundCount");
  return { id, receipt };
}

async function roundInfo(ctx, id) {
  const [status, outcome, anchorBlock, commitEnd, revealEnd, members] = await read(ctx.panel, "roundInfo", [id]);
  return { status, outcome, anchorBlock, commitEnd, revealEnd, members };
}

/** draw() arguments: the round's latest DrawSnapshot (sdk drawArgs). */
const dargs = (ctx, id) => drawArgs(pc, ctx.panel, id);

/** Mine until the anchor is in the past, then draw from a stranger. */
async function drawRound(ctx, id) {
  const { anchorBlock } = await roundInfo(ctx, id);
  const head = await pc.getBlockNumber();
  if (head < anchorBlock) await node.mine(Number(anchorBlock - head));
  await send(STRANGER(), ctx.panel, "draw", await dargs(ctx, id));
  return roundInfo(ctx, id);
}

function commitHash(roundId, member, verdict, resultHash, salt) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" }],
      [roundId, getAddress(member), verdict, resultHash, salt],
    ),
  );
}

const saltOf = (who, id) => keccak256(toHex(`salt:${who}:${id}`));
const resultOf = (verdict) => keccak256(toHex(`result:${verdict}`));

/** Members vote: votes = { [address]: verdict | null } (null = commit but never reveal; undefined = no commit). */
async function vote(ctx, id, votes) {
  for (const [who, verdict] of Object.entries(votes)) {
    if (verdict === undefined) continue;
    const v = verdict ?? PASS;
    await send(who, ctx.panel, "commitVote", [id, commitHash(id, who, v, resultOf(v), saltOf(who, id))]);
  }
  const { commitEnd } = await roundInfo(ctx, id);
  await node.setTime(Number(commitEnd) + 1);
  for (const [who, verdict] of Object.entries(votes)) {
    if (verdict === undefined || verdict === null) continue;
    await send(who, ctx.panel, "revealVote", [id, verdict, resultOf(verdict), saltOf(who, id)]);
  }
  const { revealEnd } = await roundInfo(ctx, id);
  await node.setTime(Number(revealEnd) + 1);
}

async function memberState(ctx, who) {
  const [roles, key, metaCID, relayAgentId, relayOwner, stake, locked, unbonding, unbondReadyAt] = await read(ctx.registry, "member", [who]);
  return { roles, key, metaCID, relayAgentId, relayOwner, stake, locked, unbonding, unbondReadyAt };
}

/**
 * Registry payment safety invariant, summed per account (not from the
 * contract's own counters), plus locked <= stake and the verifier list rule.
 */
async function checkRegistry(ctx, label = "registry", extraAccounts = []) {
  let stake = 0n;
  let unbonding = 0n;
  let owed = 0n;
  const expectedVerifiers = new Set();
  owed += await read(ctx.registry, "owed", [SINK]);
  const stakes = new Map();
  for (const a of [...acct, ...extraAccounts.map((x) => getAddress(x))]) {
    const m = await memberState(ctx, a);
    stakes.set(a, m.stake);
    assert.ok(m.locked <= m.stake, `${label}: locked > stake for ${a}`);
    stake += m.stake;
    unbonding += m.unbonding;
    owed += await read(ctx.registry, "owed", [a]);
    if ((m.roles & ROLE_VERIFIER) !== 0 && m.stake >= ctx.params.minVerifierStake) expectedVerifiers.add(a);
  }
  await assertConservation(pc, {
    holder: ctx.registry.address,
    asset: ctx.asset,
    parts: { stake, unbonding, owed },
    label,
  });
  assert.equal(await read(ctx.registry, "totalStake"), stake, `${label}: totalStake counter`);
  assert.equal(await read(ctx.registry, "totalUnbonding"), unbonding, `${label}: totalUnbonding counter`);
  assert.equal(await read(ctx.registry, "totalOwed"), owed, `${label}: totalOwed counter`);
  const count = await read(ctx.registry, "verifierCount");
  const listed = new Set();
  for (let i = 0n; i < count; i++) listed.add(getAddress(await read(ctx.registry, "verifierAt", [i])));
  // Listed verifiers are eligible. Below the cap every eligible member is
  // listed; at the cap an unlisted eligible member never has more stake than
  // the lowest listed one (eviction rule).
  for (const a of listed) assert.ok(expectedVerifiers.has(a), `${label}: listed ${a} is not eligible`);
  if (count < ctx.params.maxVerifiers) {
    assert.deepEqual([...listed].sort(), [...expectedVerifiers].sort(), `${label}: verifier list`);
  } else {
    const low = [...listed].reduce((m, a) => (stakes.get(a) < m ? stakes.get(a) : m), 2n ** 255n);
    for (const a of expectedVerifiers) if (!listed.has(a)) assert.ok(stakes.get(a) <= low, `${label}: unlisted ${a} outranks a listed verifier`);
  }
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

test("deploy.mjs registry/panel section: params validated and config asserted", async () => {
  assert.throws(() => validateVerificationParams({ maxVerifiers: 129n }), /maxVerifiers/);
  assert.throws(() => validateVerificationParams({ minPool: 0n }), /minPool/);
  assert.throws(() => validateVerificationParams({ minPool: 6n, maxVerifiers: 5n }), /minPool/);
  const ctx = await deployStack();
  assert.deepEqual(
    await checkVerificationConfig(pc, ctx.addresses, { relay: ctx.relay.address, params: ctx.params }),
    [],
  );
  const wrong = await checkVerificationConfig(pc, ctx.addresses, { relay: ctx.relay.address, params: { ...ctx.params, minPool: 7n } });
  assert.equal(wrong.length, 1);
  assert.match(wrong[0], /panel\.minPool/);
  // A registry constructed with maxVerifiers > 128 reverts.
  await assert.rejects(
    node.deploy(A.BondRegistry, [zeroAddress, acct[1], acct[2], zeroAddress, 1n, 1n, 129n]),
  );
});

test("V1 draw: TooEarly in the same block, stranger draws after 2 blocks, 3 operator-distinct locked members excluding excludeOps", async () => {
  const ctx = await deployStack();
  const vs = acct.slice(1, 9); // 8 verifiers on 8 operators
  for (const v of vs) await registerVerifier(ctx, v, parseEther("10"));
  assert.equal(await read(ctx.registry, "verifierCount"), 8n);
  const excluded = [vs[0], vs[1]];
  const excludeOps = excluded.map(opOf);

  // Same block: open and draw sit in one block (automine off); the draw reverts.
  await node.rpc("evm_setAutomine", [false]);
  let openHash;
  let drawHash;
  try {
    const nextId = (await read(ctx.panel, "roundCount")) + 1n;
    openHash = await node.wallet(STRANGER()).writeContract({
      address: ctx.escrow.address, abi: ctx.escrow.abi, functionName: "openRound",
      args: [1n, 3, 2, LOCK, PAYER(), excludeOps, 0n, COMMIT_W, REVEAL_W, 0], gas: 1_000_000n,
    });
    drawHash = await node.wallet(STRANGER()).writeContract({
      address: ctx.panel.address, abi: ctx.panel.abi, functionName: "draw", args: [nextId, [], [], []], gas: 3_000_000n,
    });
    await node.mine(1);
  } finally {
    await node.rpc("evm_setAutomine", [true]);
  }
  const openRc = await pc.waitForTransactionReceipt({ hash: openHash });
  const drawRc = await pc.waitForTransactionReceipt({ hash: drawHash });
  assert.equal(openRc.status, "success");
  assert.equal(drawRc.status, "reverted", "draw in the opening block must revert");
  assert.equal(openRc.blockNumber, drawRc.blockNumber);
  const id = await read(ctx.panel, "roundCount");
  // Decode the reason by replaying at that block: TooEarly.
  await assert.rejects(
    pc.simulateContract({ address: ctx.panel.address, abi: ctx.panel.abi, functionName: "draw", args: [id, [], [], []], account: STRANGER(), blockNumber: openRc.blockNumber }),
    (e) => errText(e).includes("TooEarly"),
  );
  // One block later it is still too early (block.number == anchor).
  await node.mine(1);
  await expectRevert(STRANGER(), ctx.panel, "draw", await dargs(ctx, id), "TooEarly");

  // After 2 blocks past the opening block, a stranger draws.
  await node.mine(1);
  const seed = await pc.readContract({ address: ctx.panel.address, abi: ctx.panel.abi, functionName: "seedOf", args: [id], blockTag: "pending" });
  const [preview] = await pc.readContract({ address: ctx.panel.address, abi: ctx.panel.abi, functionName: "previewDraw", args: [id, seed], blockTag: "pending" });
  const rc = await send(STRANGER(), ctx.panel, "draw", await dargs(ctx, id));
  assert.equal(rc.blockNumber, openRc.blockNumber + 3n);
  const info = await roundInfo(ctx, id);
  assert.equal(info.status, ST_VOTING);
  assert.equal(info.members.length, 3);
  assert.deepEqual(info.members, preview, "draw equals previewDraw(seedOf(round)): deterministic from the seed");
  assert.equal(new Set(info.members).size, 3, "distinct members");
  const ops = await Promise.all(info.members.map((m) => read(ctx.registry, "operatorOf", [m])));
  assert.equal(new Set(ops).size, 3, "operator-distinct members");
  for (const m of info.members) {
    assert.ok(!excluded.includes(getAddress(m)), "excludeOps honored");
    const s = await memberState(ctx, m);
    assert.equal(s.locked, LOCK, "each member locked lockPerSeat");
  }
  assert.equal(await read(ctx.panel, "lockedInRound", [id]), LOCK * 3n);
  const block = await pc.getBlock({ blockNumber: rc.blockNumber });
  assert.equal(info.commitEnd, block.timestamp + BigInt(COMMIT_W));
  assert.equal(info.revealEnd, info.commitEnd + BigInt(REVEAL_W));
  // A second draw is rejected.
  await expectRevert(STRANGER(), ctx.panel, "draw", await dargs(ctx, id), "WrongStatus");
  await checkRegistry(ctx, "V1");
});

test("V2 addresses linked to the same Relay owner are never both drawn (30 rounds)", async () => {
  const ctx = await deployStack();
  const owner = acct[1];
  const computeAddr = acct[2];
  // Agent 1 owned by `owner`; agent 2 owned by `owner` with compute = computeAddr.
  await send(DEPLOYER(), ctx.relay, "setAgent", [1n, owner, zeroAddress]);
  await send(DEPLOYER(), ctx.relay, "setAgent", [2n, owner, computeAddr]);
  // Big stakes so the linked pair dominates the draw if dedup were missing.
  await registerVerifier(ctx, owner, parseEther("1000"), { relayId: 1n });
  await registerVerifier(ctx, computeAddr, parseEther("1000"), { relayId: 2n });
  assert.equal(await read(ctx.registry, "operatorOf", [owner]), opOf(owner));
  assert.equal(await read(ctx.registry, "operatorOf", [computeAddr]), opOf(owner));
  for (const v of acct.slice(3, 8)) await registerVerifier(ctx, v, parseEther("100"));
  const lock = parseEther("0.01");
  let linkedSeats = 0;
  for (let i = 0; i < 30; i++) {
    const { id } = await openRound(ctx, { subRef: BigInt(i + 1), lock });
    const info = await drawRound(ctx, id);
    assert.equal(info.members.length, 3);
    const both = info.members.includes(owner) && info.members.includes(computeAddr);
    assert.ok(!both, `round ${id}: both linked addresses drawn`);
    if (info.members.includes(owner) || info.members.includes(computeAddr)) linkedSeats++;
    const ops = await Promise.all(info.members.map((m) => read(ctx.registry, "operatorOf", [m])));
    assert.equal(new Set(ops).size, 3);
  }
  // The linked operator holds about 2000/2500 of the weight, so it is drawn nearly every round.
  assert.ok(linkedSeats >= 25, `linked operator drawn in ${linkedSeats}/30 rounds`);
  await checkRegistry(ctx, "V2");
});

test("V3 stake weighting: 10x stake drawn more often; splitting stake across 5 unlinked addresses is neutral", async () => {
  // Part 1: 60 real rounds, one verifier with 10x stake.
  {
    const ctx = await deployStack();
    const vs = acct.slice(1, 9);
    const big = vs[0];
    await registerVerifier(ctx, big, parseEther("100"));
    for (const v of vs.slice(1)) await registerVerifier(ctx, v, parseEther("10"));
    const freq = Object.fromEntries(vs.map((v) => [v, 0]));
    const lock = parseEther("0.001");
    const ids = [];
    for (let i = 0; i < 60; i++) ids.push((await openRound(ctx, { subRef: BigInt(i + 1), lock })).id);
    await node.mine(2);
    for (const id of ids) {
      await send(STRANGER(), ctx.panel, "draw", await dargs(ctx, id));
      const info = await roundInfo(ctx, id);
      assert.equal(info.members.length, 3);
      for (const m of info.members) freq[getAddress(m)]++;
    }
    const counts = vs.map((v) => freq[v]);
    const sorted = [...counts].sort((a, b) => a - b);
    const median = (sorted[3] + sorted[4]) / 2;
    console.log(`# V3 part 1 frequencies over 60 rounds (10x first): ${counts.join(", ")}; median ${median}`);
    assert.ok(freq[big] >= 1.5 * median, `10x verifier drawn ${freq[big]} times, median ${median}`);
    await checkRegistry(ctx, "V3a");
  }

  // Part 2: same total stake as one address versus split over 5 unlinked
  // addresses. The draw sampler is run through previewDraw with 800 fixed
  // seeds per scenario (the exact code path draw() uses, as V1 checks), so
  // the result is deterministic rather than flaky.
  const SEEDS = 800;
  const seeds = Array.from({ length: SEEDS }, (_, i) => keccak256(toHex(`v3-seed-${i}`)));
  async function scenario(groupStakes) {
    const ctx = await deployStack();
    const others = acct.slice(1, 8); // 7 single-address operators at 10 ETH
    for (const v of others) await registerVerifier(ctx, v, parseEther("10"));
    const group = acct.slice(8, 8 + groupStakes.length);
    for (let i = 0; i < group.length; i++) await registerVerifier(ctx, group[i], groupStakes[i]);
    const { id } = await openRound(ctx, { lock: parseEther("0.001") });
    let hit = 0;
    let seats = 0;
    for (let i = 0; i < SEEDS; i += 100) {
      const batch = await Promise.all(
        seeds.slice(i, i + 100).map((s) => read(ctx.panel, "previewDraw", [id, s])),
      );
      for (const [members, , noPool] of batch) {
        assert.equal(noPool, false);
        assert.equal(members.length, 3);
        const n = members.filter((m) => group.includes(getAddress(m))).length;
        seats += n;
        if (n > 0) hit++;
      }
    }
    // A real draw on this pool matches the sampler too.
    const seedNow = await (async () => {
      const { anchorBlock } = await roundInfo(ctx, id);
      const head = await pc.getBlockNumber();
      if (head < anchorBlock) await node.mine(Number(anchorBlock - head));
      return pc.readContract({ address: ctx.panel.address, abi: ctx.panel.abi, functionName: "seedOf", args: [id], blockTag: "pending" });
    })();
    const [expected] = await pc.readContract({ address: ctx.panel.address, abi: ctx.panel.abi, functionName: "previewDraw", args: [id, seedNow], blockTag: "pending" });
    await send(STRANGER(), ctx.panel, "draw", await dargs(ctx, id));
    assert.deepEqual((await roundInfo(ctx, id)).members, expected);
    return { rate: hit / SEEDS, seats: seats / SEEDS };
  }
  const one = await scenario([parseEther("10")]);
  const split = await scenario(Array(5).fill(parseEther("2")));
  console.log(
    `# V3 part 2 selection rate (committee holds >= 1 group seat): one address ${one.rate.toFixed(3)}, ` +
      `split over 5 ${split.rate.toFixed(3)} (analytic 0.375 for both); expected seats ${one.seats.toFixed(3)} vs ${split.seats.toFixed(3)}`,
  );
  assert.ok(split.rate <= one.rate * 1.25, `split rate ${split.rate} exceeds one-address rate ${one.rate} by more than 25%`);
  assert.ok(Math.abs(one.rate - 0.375) < 0.06, `one-address rate ${one.rate} far from 0.375`);
  assert.ok(Math.abs(split.rate - 0.375) < 0.06, `split rate ${split.rate} far from 0.375`);
});

test("V4 fewer than minPool eligible operators gives NoPool, and resolve returns OUT_NO_POOL", async () => {
  const ctx = await deployStack();
  for (const v of acct.slice(1, 5)) await registerVerifier(ctx, v, parseEther("10")); // 4 < minPool 5
  const { id } = await openRound(ctx);
  const head = await pc.getBlockNumber();
  await node.mine(2);
  const rc = await send(STRANGER(), ctx.panel, "draw", await dargs(ctx, id));
  assert.ok(rc.blockNumber > head);
  let info = await roundInfo(ctx, id);
  assert.equal(info.status, ST_NO_POOL);
  assert.equal(info.members.length, 0);
  for (const v of acct.slice(1, 5)) assert.equal((await memberState(ctx, v)).locked, 0n, "no lock on NoPool");

  // Exclusions count too: 6 operators, 2 excluded, leaves 4 < 5.
  await registerVerifier(ctx, acct[5], parseEther("10"));
  await registerVerifier(ctx, acct[6], parseEther("10"));
  const r2 = (await openRound(ctx, { excludeOps: [opOf(acct[1]), opOf(acct[2])] })).id;
  await drawRound(ctx, r2);
  assert.equal((await roundInfo(ctx, r2)).status, ST_NO_POOL);
  // Free stake below lockPerSeat makes a verifier ineligible.
  const r3 = (await openRound(ctx, { lock: parseEther("11") })).id;
  await drawRound(ctx, r3);
  assert.equal((await roundInfo(ctx, r3)).status, ST_NO_POOL);
  // Without exclusions 6 >= 5 draws.
  const r4 = (await openRound(ctx)).id;
  assert.equal((await drawRound(ctx, r4)).status, ST_VOTING);

  await send(STRANGER(), ctx.escrow, "resolve", [id]);
  assert.equal(await read(ctx.escrow, "lastOutcome"), OUT_NO_POOL);
  assert.deepEqual(await read(ctx.escrow, "lastMajority"), []);
  assert.deepEqual(await read(ctx.escrow, "lastOthers"), []);
  info = await roundInfo(ctx, id);
  assert.equal(info.outcome, OUT_NO_POOL);
  await expectRevert(STRANGER(), ctx.escrow, "resolve", [id], "AlreadyResolved");
  await send(STRANGER(), ctx.escrow, "release", [id]); // no-op on NoPool
  await checkRegistry(ctx, "V4");
});

test("V5 expired anchor: draw reverts, reanchor then draw succeeds; abandon after drawTimeout", async () => {
  const ctx = await deployStack();
  for (const v of acct.slice(1, 7)) await registerVerifier(ctx, v, parseEther("10"));
  const { id } = await openRound(ctx);
  const { anchorBlock } = await roundInfo(ctx, id);
  await expectRevert(STRANGER(), ctx.panel, "reanchor", [id], "NotExpired");
  // Pending block number will be anchor + 257.
  const head = await pc.getBlockNumber();
  await node.mine(Number(anchorBlock + 256n - head));
  await expectRevert(STRANGER(), ctx.panel, "draw", await dargs(ctx, id), "AnchorExpired");
  const rc = await send(STRANGER(), ctx.panel, "reanchor", [id]);
  const after = await roundInfo(ctx, id);
  assert.equal(after.anchorBlock, rc.blockNumber + 2n);
  assert.equal(after.status, ST_PENDING);
  await expectRevert(STRANGER(), ctx.panel, "draw", await dargs(ctx, id), "TooEarly");
  const info = await drawRound(ctx, id);
  assert.equal(info.status, ST_VOTING);
  assert.equal(info.members.length, 3);

  // abandon
  const r2 = (await openRound(ctx)).id;
  await expectRevert(STRANGER(), ctx.panel, "abandon", [r2], "TooEarly");
  await node.increaseTime(DAY + 1);
  await send(STRANGER(), ctx.panel, "abandon", [r2]);
  assert.equal((await roundInfo(ctx, r2)).status, ST_NO_POOL);
  await node.mine(2);
  await expectRevert(STRANGER(), ctx.panel, "draw", await dargs(ctx, r2), "WrongStatus");
  await expectRevert(STRANGER(), ctx.panel, "abandon", [r2], "WrongStatus");
  // An undrawn round past drawTimeout also resolves as NO_POOL directly.
  const r3 = (await openRound(ctx)).id;
  await expectRevert(STRANGER(), ctx.escrow, "resolve", [r3], "WrongStatus");
  await node.increaseTime(DAY + 1);
  await send(STRANGER(), ctx.escrow, "resolve", [r3]);
  assert.equal(await read(ctx.escrow, "lastOutcome"), OUT_NO_POOL);
  await checkRegistry(ctx, "V5");
});

test("V6 commit and reveal rules", async () => {
  const ctx = await deployStack();
  const vs = acct.slice(1, 7);
  for (const v of vs) await registerVerifier(ctx, v, parseEther("10"));
  const { id } = await openRound(ctx);
  const { members } = await drawRound(ctx, id);
  const [m0, m1, m2] = members;
  const outsider = vs.find((v) => !members.includes(v));
  const h0 = commitHash(id, m0, PASS, resultOf(PASS), saltOf(m0, id));

  await expectRevert(outsider, ctx.panel, "commitVote", [id, h0], "NotMember");
  await expectRevert(STRANGER(), ctx.panel, "commitVote", [id, h0], "NotMember");
  await expectRevert(m0, ctx.panel, "commitVote", [id, `0x${"0".repeat(64)}`], "BadReveal");
  await send(m0, ctx.panel, "commitVote", [id, h0]);
  await expectRevert(m0, ctx.panel, "commitVote", [id, h0], "AlreadyCommitted");
  // Commit replay: m0's hash is bound to m0's address, so it fails for m1 at reveal.
  await send(m1, ctx.panel, "commitVote", [id, h0]);
  await send(m2, ctx.panel, "commitVote", [id, commitHash(id, m2, FAIL, resultOf(FAIL), saltOf(m2, id))]);
  // Reveal before commitEnd reverts.
  await expectRevert(m0, ctx.panel, "revealVote", [id, PASS, resultOf(PASS), saltOf(m0, id)], "TooEarly");
  const { commitEnd, revealEnd } = await roundInfo(ctx, id);
  await node.setTime(Number(commitEnd) + 1);
  await expectRevert(m2, ctx.panel, "commitVote", [id, h0], "CommitClosed");
  // Mismatched reveals: wrong verdict, wrong salt, wrong result hash, another member's commit.
  await expectRevert(m0, ctx.panel, "revealVote", [id, FAIL, resultOf(PASS), saltOf(m0, id)], "BadReveal");
  await expectRevert(m0, ctx.panel, "revealVote", [id, PASS, resultOf(PASS), saltOf(m1, id)], "BadReveal");
  await expectRevert(m0, ctx.panel, "revealVote", [id, PASS, resultOf(FAIL), saltOf(m0, id)], "BadReveal");
  await expectRevert(m1, ctx.panel, "revealVote", [id, PASS, resultOf(PASS), saltOf(m0, id)], "BadReveal");
  await expectRevert(m0, ctx.panel, "revealVote", [id, 5, resultOf(PASS), saltOf(m0, id)], "BadVerdict");
  await expectRevert(outsider, ctx.panel, "revealVote", [id, PASS, resultOf(PASS), saltOf(outsider, id)], "NotMember");
  const rc = await send(m0, ctx.panel, "revealVote", [id, PASS, resultOf(PASS), saltOf(m0, id)]);
  assert.ok(rc.logs.length >= 2, "VoteRevealed and ValidationResponded emitted");
  // Double reveal reverts.
  await expectRevert(m0, ctx.panel, "revealVote", [id, PASS, resultOf(PASS), saltOf(m0, id)], "AlreadyRevealed");
  const v = await read(ctx.panel, "vote", [id, m0]);
  assert.equal(v[1], PASS);
  assert.equal(v[3], true);
  // Reveal after revealEnd reverts.
  await node.setTime(Number(revealEnd) + 1);
  await expectRevert(m2, ctx.panel, "revealVote", [id, FAIL, resultOf(FAIL), saltOf(m2, id)], "RevealClosed");
  // Commit after commitEnd reverts (fresh round).
  const r2 = (await openRound(ctx)).id;
  const i2 = await drawRound(ctx, r2);
  await node.setTime(Number(i2.commitEnd) + 1);
  await expectRevert(i2.members[0], ctx.panel, "commitVote", [r2, h0], "CommitClosed");
});

test("V7 resolve 2-1: PASS, minority unlocked and unslashed; non-revealer's full lock slashed to the sink, not the payer; majority locked until release", async () => {
  const ctx = await deployStack();
  const vs = acct.slice(1, 7);
  for (const v of vs) await registerVerifier(ctx, v, parseEther("10"));
  const payer = PAYER();

  // Round A: PASS, PASS, FAIL.
  const a = (await openRound(ctx, { payer })).id;
  const ia = await drawRound(ctx, a);
  const [x, y, z] = ia.members;
  const before = Object.fromEntries(await Promise.all(ia.members.map(async (m) => [m, await memberState(ctx, m)])));
  await expectRevert(STRANGER(), ctx.escrow, "resolve", [a], "TooEarly");
  await vote(ctx, a, { [x]: PASS, [y]: PASS, [z]: FAIL });
  await send(STRANGER(), ctx.escrow, "resolve", [a]);
  assert.equal(await read(ctx.escrow, "lastOutcome"), OUT_PASS);
  assert.deepEqual(await read(ctx.escrow, "lastMajority"), [x, y]);
  assert.deepEqual(await read(ctx.escrow, "lastOthers"), [z]);
  let info = await roundInfo(ctx, a);
  assert.equal(info.status, ST_RESOLVED);
  assert.equal(info.outcome, OUT_PASS);
  const zs = await memberState(ctx, z);
  assert.equal(zs.locked, 0n, "minority unlocked");
  assert.equal(zs.stake, before[z].stake, "minority not slashed");
  for (const m of [x, y]) assert.equal((await memberState(ctx, m)).locked, LOCK, "majority still locked");
  assert.equal(await read(ctx.ledger, "verifierOutcome", [x, a]), VREP_MAJORITY);
  assert.equal(await read(ctx.ledger, "verifierOutcome", [z, a]), VREP_MINORITY);
  assert.equal(await read(ctx.registry, "owed", [payer]), 0n);
  await checkRegistry(ctx, "V7 resolved A");
  await send(STRANGER(), ctx.escrow, "release", [a]);
  for (const m of [x, y]) {
    const s = await memberState(ctx, m);
    assert.equal(s.locked, 0n, "release unlocks the majority");
    assert.equal(s.stake, before[m].stake);
  }
  assert.equal((await roundInfo(ctx, a)).status, ST_RELEASED);
  await send(STRANGER(), ctx.escrow, "release", [a]); // idempotent no-op

  // Round B: PASS, PASS, and a member that commits but never reveals.
  const b = (await openRound(ctx, { payer, subRef: 2n })).id;
  const ib = await drawRound(ctx, b);
  const [p, q, silent] = ib.members;
  const silentBefore = await memberState(ctx, silent);
  await vote(ctx, b, { [p]: PASS, [q]: PASS, [silent]: null });
  await send(STRANGER(), ctx.escrow, "resolve", [b]);
  assert.equal(await read(ctx.escrow, "lastOutcome"), OUT_PASS);
  assert.deepEqual(await read(ctx.escrow, "lastOthers"), [silent]);
  const ss = await memberState(ctx, silent);
  assert.equal(ss.stake, silentBefore.stake - LOCK, "non-revealer loses its full lock");
  assert.equal(ss.locked, 0n);
  // Regression (game-theory-r1-03): the payer controls inputs that can make
  // honest members abstain, so it must not profit from non-reveal slashes.
  assert.equal(await read(ctx.registry, "owed", [payer]), 0n, "non-reveal slash is not credited to the payer");
  assert.equal(await read(ctx.registry, "owed", [SINK]), LOCK, "non-reveal slash credited to the sink");
  assert.equal(await read(ctx.ledger, "verifierOutcome", [silent, b]), VREP_NON_REVEAL);
  await checkRegistry(ctx, "V7 resolved B");
  await send(STRANGER(), ctx.escrow, "release", [b]);

  // Round C: PASS, PASS_PUBLIC_ONLY, FAIL gives NO_QUORUM: every revealer is a
  // fee seat, unlocked and unslashed.
  const c = (await openRound(ctx, { payer, subRef: 3n })).id;
  const ic = await drawRound(ctx, c);
  await vote(ctx, c, { [ic.members[0]]: PASS, [ic.members[1]]: PASS_PUBLIC_ONLY, [ic.members[2]]: FAIL });
  await send(STRANGER(), ctx.escrow, "resolve", [c]);
  assert.equal(await read(ctx.escrow, "lastOutcome"), OUT_NO_QUORUM);
  assert.deepEqual(await read(ctx.escrow, "lastMajority"), ic.members);
  assert.deepEqual(await read(ctx.escrow, "lastOthers"), []);
  assert.equal(await read(ctx.panel, "lockedInRound", [c]), 0n);
  for (const m of ic.members) assert.equal((await memberState(ctx, m)).locked, 0n);
  info = await roundInfo(ctx, c);
  assert.equal(info.outcome, OUT_NO_QUORUM);

  // The payer has nothing to withdraw.
  await expectRevert(payer, ctx.registry, "withdraw", [acct[16]], "NothingOwed");
  await checkRegistry(ctx, "V7 end");
});

test("V8 slashMajority moves at most `cap` from the majority's locks to `to` and unlocks the rest", async () => {
  const ctx = await deployStack();
  for (const v of acct.slice(1, 7)) await registerVerifier(ctx, v, parseEther("10"));
  const { id } = await openRound(ctx);
  const info = await drawRound(ctx, id);
  const [x, y, z] = info.members;
  await expectRevert(STRANGER(), ctx.escrow, "slashMajority", [id, acct[15], LOCK, false], "WrongStatus");
  await vote(ctx, id, { [x]: PASS, [y]: PASS, [z]: FAIL });
  await send(STRANGER(), ctx.escrow, "resolve", [id]);
  const before = Object.fromEntries(await Promise.all(info.members.map(async (m) => [m, await memberState(ctx, m)])));
  const to = acct[15];
  // Regression (escrow-funds-r1-1, game-theory-r1-01/02): the total paid is
  // capped (the escrow passes the appeal fees), split over the quorum seats.
  const cap = LOCK / 2n;
  await send(STRANGER(), ctx.escrow, "slashMajority", [id, to, cap, false]);
  for (const m of [x, y]) {
    const s = await memberState(ctx, m);
    assert.equal(s.stake, before[m].stake - cap / 2n, "each quorum seat pays cap / seats");
    assert.equal(s.locked, 0n, "the rest of the lock is released");
    assert.equal(await read(ctx.ledger, "verifierOutcome", [m, id]), VREP_OVERTURNED);
  }
  assert.equal((await memberState(ctx, z)).stake, before[z].stake, "minority untouched");
  assert.equal(await read(ctx.registry, "owed", [to]), cap);
  assert.equal((await roundInfo(ctx, id)).status, ST_RELEASED);
  assert.equal(await read(ctx.panel, "lockedInRound", [id]), 0n);
  await expectRevert(STRANGER(), ctx.escrow, "slashMajority", [id, to, cap, false], "WrongStatus");
  await send(STRANGER(), ctx.escrow, "release", [id]); // no-op after slashing
  await checkRegistry(ctx, "V8");
  const bal = await pc.getBalance({ address: to });
  const rc = await send(to, ctx.registry, "withdraw", [to]);
  const gas = rc.gasUsed * rc.effectiveGasPrice;
  assert.equal(await pc.getBalance({ address: to }), bal + cap - gas);
  await checkRegistry(ctx, "V8 after withdraw");

  // A cap above the locks takes at most each seat's lock.
  const r2 = (await openRound(ctx, { subRef: 2n })).id;
  const i2 = await drawRound(ctx, r2);
  await vote(ctx, r2, { [i2.members[0]]: FAIL, [i2.members[1]]: FAIL, [i2.members[2]]: FAIL });
  await send(STRANGER(), ctx.escrow, "resolve", [r2]);
  await send(STRANGER(), ctx.escrow, "slashMajority", [r2, to, 100n * LOCK, false]);
  assert.equal(await read(ctx.registry, "owed", [to]), 3n * LOCK);
  await checkRegistry(ctx, "V8 large cap");
});

test("V9 unbonding: limited to free stake, 7 day delay, verifier below minimum delisted", async () => {
  const ctx = await deployStack();
  const vs = acct.slice(1, 7);
  for (const v of vs) await registerVerifier(ctx, v, parseEther("2"));
  const { id } = await openRound(ctx, { lock: parseEther("1.5") });
  const info = await drawRound(ctx, id);
  const m = info.members[0];
  // m has 2 staked, 1.5 locked: free is 0.5.
  assert.equal(await read(ctx.registry, "freeStake", [m]), parseEther("0.5"));
  await expectRevert(m, ctx.registry, "requestUnbond", [parseEther("0.6")], "InsufficientFree");
  await send(m, ctx.registry, "requestUnbond", [parseEther("0.5")]);
  // 1.5 < minVerifierStake? no: stake is 1.5 >= 1, still listed.
  assert.equal(await read(ctx.registry, "isVerifier", [m]), true);

  const w = vs.find((v) => !info.members.includes(v));
  await send(w, ctx.registry, "requestUnbond", [parseEther("1.5")]); // 0.5 left < 1: delisted
  assert.equal(await read(ctx.registry, "isVerifier", [w]), false);
  await checkRegistry(ctx, "V9 after unbond");
  await expectRevert(w, ctx.registry, "withdrawUnbonded", [], "NotReady");
  await node.increaseTime(7 * DAY - 60);
  await expectRevert(w, ctx.registry, "withdrawUnbonded", [], "NotReady");
  await node.increaseTime(120);
  const bal = await pc.getBalance({ address: w });
  const rc = await send(w, ctx.registry, "withdrawUnbonded", []);
  assert.equal(await pc.getBalance({ address: w }), bal + parseEther("1.5") - rc.gasUsed * rc.effectiveGasPrice);
  await expectRevert(w, ctx.registry, "withdrawUnbonded", [], "BadAmount");
  // A delisted verifier is never drawn: re-adding stake relists it.
  await send(w, ctx.registry, "addStake", [parseEther("1")], parseEther("1"));
  assert.equal(await read(ctx.registry, "isVerifier", [w]), true);
  await checkRegistry(ctx, "V9 end");
});

test("V10 access control: lock, unlock, slash only from the panel; openRound, resolve, release, slashMajority only from the escrow", async () => {
  const ctx = await deployStack();
  for (const v of acct.slice(1, 7)) await registerVerifier(ctx, v, parseEther("10"));
  const v = acct[1];
  for (const who of [STRANGER(), v, ctx.escrow.address === acct[0] ? acct[2] : acct[0]]) {
    await expectRevert(who, ctx.registry, "lock", [v, 1n], "NotPanel");
    await expectRevert(who, ctx.registry, "unlock", [v, 0n], "NotPanel");
    await expectRevert(who, ctx.registry, "slashLocked", [v, 0n, who], "NotPanel");
  }
  // The escrow itself is not the panel either (impersonated).
  await node.rpc("anvil_impersonateAccount", [ctx.escrow.address]);
  await node.setBalance(ctx.escrow.address, parseEther("1"));
  await expectRevert(ctx.escrow.address, ctx.registry, "lock", [v, 1n], "NotPanel");
  await node.rpc("anvil_stopImpersonatingAccount", [ctx.escrow.address]);

  await expectRevert(STRANGER(), ctx.panel, "openRound", [1n, 3, 2, LOCK, PAYER(), [], 0n, COMMIT_W, REVEAL_W, 0], "NotEscrow");
  const { id } = await openRound(ctx);
  for (const fn of ["resolve", "release"]) await expectRevert(STRANGER(), ctx.panel, fn, [id], "NotEscrow");
  await expectRevert(STRANGER(), ctx.panel, "slashMajority", [id, STRANGER(), 1n, false], "NotEscrow");
  // Bad round parameters from the escrow.
  await expectRevert(STRANGER(), ctx.escrow, "openRound", [1n, 3, 1, LOCK, PAYER(), [], 0n, COMMIT_W, REVEAL_W, 0], "BadParams");
  await expectRevert(STRANGER(), ctx.escrow, "openRound", [1n, 3, 4, LOCK, PAYER(), [], 0n, COMMIT_W, REVEAL_W, 0], "BadParams");
  await expectRevert(STRANGER(), ctx.escrow, "openRound", [1n, 17, 9, LOCK, PAYER(), [], 0n, COMMIT_W, REVEAL_W, 0], "BadParams");
  await expectRevert(STRANGER(), ctx.escrow, "openRound", [1n, 3, 2, 0n, PAYER(), [], 0n, COMMIT_W, REVEAL_W, 0], "BadParams");
  await expectRevert(STRANGER(), ctx.escrow, "openRound", [1n, 3, 2, LOCK, PAYER(), [], 99n, COMMIT_W, REVEAL_W, 0], "BadRound");
});

test("V11 Relay linking: owner and compute succeed, stranger and unknown id revert BadLink, refreshLink clears after an owner change", async () => {
  const ctx = await deployStack();
  const [owner, compute, stranger, other] = [acct[1], acct[2], acct[3], acct[4]];
  await send(DEPLOYER(), ctx.relay, "setAgent", [7n, owner, compute]);
  await expectRevert(stranger, ctx.registry, "register", [ROLE_VERIFIER, toHex("k", { size: 32 }), "m", 7n], "BadLink", parseEther("1"));
  await expectRevert(stranger, ctx.registry, "register", [ROLE_VERIFIER, toHex("k", { size: 32 }), "m", 999n], "BadLink", parseEther("1"));
  await registerVerifier(ctx, owner, parseEther("2"), { relayId: 7n, roles: ROLE_PROVIDER | ROLE_VERIFIER });
  await registerVerifier(ctx, compute, parseEther("2"), { relayId: 7n });
  assert.equal(await read(ctx.registry, "relayAgentOf", [owner]), 7n);
  assert.equal(await read(ctx.registry, "relayAgentOf", [compute]), 7n);
  assert.equal(await read(ctx.registry, "operatorOf", [compute]), opOf(owner));
  assert.equal(await read(ctx.registry, "isProvider", [owner]), true);
  assert.equal(await read(ctx.registry, "isProvider", [compute]), false);
  await expectRevert(owner, ctx.registry, "register", [ROLE_VERIFIER, toHex("k", { size: 32 }), "m", 0n], "AlreadyRegistered");
  await expectRevert(other, ctx.registry, "register", [0, toHex("k", { size: 32 }), "m", 0n], "BadRoles");

  // refreshLink while unchanged keeps both links.
  await send(stranger, ctx.registry, "refreshLink", [owner]);
  await send(stranger, ctx.registry, "refreshLink", [compute]);
  assert.equal(await read(ctx.registry, "relayAgentOf", [compute]), 7n);

  // Owner changes: both links become stale and anyone clears them.
  await send(DEPLOYER(), ctx.relay, "setAgent", [7n, other, compute]);
  await send(stranger, ctx.registry, "refreshLink", [compute]);
  await send(stranger, ctx.registry, "refreshLink", [owner]);
  for (const a of [owner, compute]) {
    assert.equal(await read(ctx.registry, "relayAgentOf", [a]), 0n);
    assert.equal(await read(ctx.registry, "operatorOf", [a]), opOf(a), "operator falls back to the address");
  }
  // setKey / setMeta.
  const k2 = keccak256(toHex("new-key"));
  await send(owner, ctx.registry, "setKey", [k2]);
  assert.equal(await read(ctx.registry, "encKey", [owner]), k2);
  await send(owner, ctx.registry, "setMeta", ["ipfs://new"]);
  assert.equal((await memberState(ctx, owner)).metaCID, "ipfs://new");
  await expectRevert(stranger, ctx.registry, "setKey", [k2], "NotRegistered");

  // A compute-linked address loses its link when the compute address changes.
  await send(DEPLOYER(), ctx.relay, "setAgent", [8n, other, acct[5]]);
  await registerVerifier(ctx, acct[5], parseEther("2"), { relayId: 8n });
  await send(DEPLOYER(), ctx.relay, "setAgent", [8n, other, acct[6]]);
  await send(stranger, ctx.registry, "refreshLink", [acct[5]]);
  assert.equal(await read(ctx.registry, "relayAgentOf", [acct[5]]), 0n);

  // Linking is disabled when the registry has no relay.
  const noRelay = await deployStack({ relay: false });
  await expectRevert(owner, noRelay.registry, "register", [ROLE_VERIFIER, toHex("k", { size: 32 }), "m", 7n], "BadLink", parseEther("1"));
  await checkRegistry(ctx, "V11");
});

test("V12 registry conservation (ETH and ERC-20, fee-on-transfer rejected, all zero after exits) and runtime size < 24,576", async () => {
  for (const name of ["BondRegistry", "VerifierPanel"]) {
    const size = (A[name].deployedBytecode.length - 2) / 2;
    console.log(`# ${name} runtime ${size} bytes`);
    assert.ok(size < MAX_RUNTIME, `${name} runtime ${size} >= ${MAX_RUNTIME}`);
  }

  // ERC-20 deployment: stake, slash, unbond, withdraw everything.
  const token = { address: await node.deploy(A.PassToken, ["Pass USD", "pUSD", 18]), abi: A.PassToken.abi };
  const ctx = await deployStack({ asset: token.address });
  const vs = acct.slice(1, 7);
  for (const v of vs) {
    await send(DEPLOYER(), token, "mint", [v, parseEther("100")]);
    await send(v, token, "approve", [ctx.registry.address, parseEther("100")]);
    await expectRevert(v, ctx.registry, "register", [ROLE_VERIFIER, keccak256(toHex(v)), "m", 0n], "BadAmount", 1n);
    await registerVerifier(ctx, v, undefined);
    await send(v, ctx.registry, "addStake", [parseEther("10")]);
  }
  await expectRevert(vs[0], ctx.registry, "addStake", [parseEther("1")], "BadAmount", 1n);
  await checkRegistry(ctx, "V12 staked");
  const { id } = await openRound(ctx);
  const info = await drawRound(ctx, id);
  await checkRegistry(ctx, "V12 drawn");
  await vote(ctx, id, { [info.members[0]]: PASS, [info.members[1]]: PASS, [info.members[2]]: null });
  await send(STRANGER(), ctx.escrow, "resolve", [id]);
  await checkRegistry(ctx, "V12 resolved");
  await send(STRANGER(), ctx.escrow, "slashMajority", [id, acct[15], 2n * LOCK, false]);
  await checkRegistry(ctx, "V12 slashed");
  await send(acct[15], ctx.registry, "withdraw", [acct[15]]);
  assert.equal(await read(token, "balanceOf", [acct[15]]), 2n * LOCK);
  assert.equal(await read(ctx.registry, "owed", [SINK]), LOCK, "non-reveal slash sits in the sink");
  for (const v of vs) {
    const free = await read(ctx.registry, "freeStake", [v]);
    await send(v, ctx.registry, "requestUnbond", [free]);
  }
  await checkRegistry(ctx, "V12 unbonding");
  await node.increaseTime(7 * DAY + 1);
  for (const v of vs) await send(v, ctx.registry, "withdrawUnbonded", []);
  await checkRegistry(ctx, "V12 exited");
  assert.equal(await read(token, "balanceOf", [ctx.registry.address]), LOCK, "registry holds only the burned sink balance after every exit");

  // Fee-on-transfer asset is rejected by the balance-delta check.
  const fee = { address: await node.deploy(A.FeeToken, [100n]), abi: A.FeeToken.abi };
  const fctx = await deployStack({ asset: fee.address });
  const fv = acct[1];
  await send(DEPLOYER(), fee, "mint", [fv, parseEther("10")]);
  await send(fv, fee, "approve", [fctx.registry.address, parseEther("10")]);
  await registerVerifier(fctx, fv, undefined);
  await expectRevert(fv, fctx.registry, "addStake", [parseEther("5")], "FeeToken");
  await checkRegistry(fctx, "V12 fee token");

  // ETH deployment: all zero after exits, including slash proceeds.
  const ectx = await deployStack();
  for (const v of vs) await registerVerifier(ectx, v, parseEther("3"));
  const r = (await openRound(ectx)).id;
  const ri = await drawRound(ectx, r);
  await vote(ectx, r, { [ri.members[0]]: PASS, [ri.members[1]]: FAIL });
  await send(STRANGER(), ectx.escrow, "resolve", [r]); // NO_QUORUM, third member slashed to the sink
  await checkRegistry(ectx, "V12 eth resolved");
  for (const v of vs) await send(v, ectx.registry, "requestUnbond", [await read(ectx.registry, "freeStake", [v])]);
  await node.increaseTime(7 * DAY + 1);
  for (const v of vs) await send(v, ectx.registry, "withdrawUnbonded", []);
  await checkRegistry(ectx, "V12 eth exited");
  assert.equal(await pc.getBalance({ address: ectx.registry.address }), await read(ectx.registry, "owed", [SINK]));
});

test("Extra: a re-entering receiver cannot double-withdraw unbonded stake or slash proceeds", async () => {
  const ctx = await deployStack();
  const RR = load("ReentrantReceiver");
  const rr = { address: await node.deploy(RR, [], acct[1]), abi: RR.abi };
  const regAbi = ctx.registry.abi;
  const data = (functionName, args = []) => encodeFunctionData({ abi: regAbi, functionName, args });
  await send(acct[1], rr, "exec", [ctx.registry.address, parseEther("2"), data("register", [ROLE_VERIFIER, keccak256(toHex("rr")), "m", 0n])], parseEther("2"));
  await send(acct[1], rr, "exec", [ctx.registry.address, 0n, data("requestUnbond", [parseEther("1")])]);
  await node.increaseTime(7 * DAY + 1);
  await send(acct[1], rr, "arm", [ctx.registry.address, data("withdrawUnbonded")]);
  await send(acct[1], rr, "exec", [ctx.registry.address, 0n, data("withdrawUnbonded")]);
  assert.equal(await read(rr, "attempts"), 1n);
  assert.equal(await read(rr, "lastReentryOk"), false, "re-entry must fail");
  assert.equal(await read(rr, "received"), parseEther("1"), "paid exactly once");
  await checkRegistry(ctx, "reentrancy", [rr.address]);
});

test("Extra: draw gas stays bounded with the maximum 128 verifiers; a full list never reverts and a higher stake evicts the lowest", async () => {
  const ctx = await deployStack();
  const extra = Array.from({ length: 129 }, (_, i) => getAddress(`0x${(0xbeef0000 + i).toString(16).padStart(40, "0")}`));
  for (const a of extra) {
    await node.rpc("anvil_impersonateAccount", [a]);
    await node.setBalance(a, parseEther("100"));
  }
  const imp = (a) => createWalletClient({ account: a, chain: node.chain, transport: http(node.url) });
  for (let i = 0; i < 128; i++) {
    const hash = await imp(extra[i]).writeContract({
      address: ctx.registry.address, abi: ctx.registry.abi, functionName: "register",
      args: [ROLE_VERIFIER, keccak256(toHex(`k${i}`)), "m", 0n], value: parseEther(String(1 + (i % 7))),
    });
    if (i % 32 === 31 || i === 127) assert.equal((await pc.waitForTransactionReceipt({ hash })).status, "success");
  }
  assert.equal(await read(ctx.registry, "verifierCount"), 128n);
  // Regression (panel-registry-r1-2): a full list no longer reverts register
  // or addStake. A newcomer with no more stake than the lowest listed
  // verifier stays unlisted; topping up past it evicts the lowest.
  await send(extra[128], ctx.registry, "register", [ROLE_PROVIDER | ROLE_VERIFIER, keccak256(toHex("k128")), "m", 0n], parseEther("1"));
  assert.equal(await read(ctx.registry, "isVerifier", [extra[128]]), false, "equal stake does not evict");
  assert.equal(await read(ctx.registry, "isProvider", [extra[128]]), true);
  await send(extra[128], ctx.registry, "addStake", [parseEther("9")], parseEther("9"));
  assert.equal(await read(ctx.registry, "isVerifier", [extra[128]]), true, "higher stake evicts the lowest");
  assert.equal(await read(ctx.registry, "verifierCount"), 128n);
  assert.equal(await read(ctx.registry, "isVerifier", [extra[0]]), false, "the first lowest-stake verifier was evicted");
  await checkRegistry(ctx, "eviction", extra);

  // Worst case: 5 seats, 32 excluded operators, and an excluded earlier round.
  const r1 = (await openRound(ctx, { n: 5, k: 4, lock: parseEther("0.1") })).id;
  await drawRound(ctx, r1);
  const excludeOps = extra.slice(100, 132).map(opOf);
  const { id } = await openRound(ctx, { n: 5, k: 4, lock: parseEther("0.1"), excludeOps, excludeRound: r1 });
  const info = await drawRound(ctx, id);
  assert.equal(info.status, ST_VOTING);
  const r1Members = (await roundInfo(ctx, r1)).members;
  for (const m of info.members) {
    assert.ok(!r1Members.includes(m), "members of the excluded round are not redrawn");
    assert.ok(!excludeOps.includes(opOf(m)), "excluded operators are not drawn");
  }
  const logs = await pc.getContractEvents({ address: ctx.panel.address, abi: ctx.panel.abi, eventName: "Drawn", args: { roundId: id } });
  const rc = await pc.getTransactionReceipt({ hash: logs[0].transactionHash });
  console.log(`# draw gas with 128 verifiers, n=5, 32 excludeOps, excludeRound: ${rc.gasUsed}`);
  assert.ok(rc.gasUsed < 3_000_000n, `draw used ${rc.gasUsed} gas`);
  for (const a of extra) await node.rpc("anvil_stopImpersonatingAccount", [a]);
  await checkRegistry(ctx, "gas bound", extra);
});

// ---------------------------------------------------------------------------
// Regression tests for the round-1 review findings (see protocol/README.md,
// Deviations: "Draw snapshot", "Party address exclusion", "Appeal reserve").
// ---------------------------------------------------------------------------

test("R-panel-1: stake changes after the seed is known cannot steer the committee (draw uses the open-time snapshot)", async () => {
  const ctx = await deployStack();
  const vs = acct.slice(1, 9);
  for (const v of vs) await registerVerifier(ctx, v, parseEther("10"));
  const attacker = vs[0];
  const { id } = await openRound(ctx, { lock: parseEther("0.01") });
  const [, addrs, free, ops] = await dargs(ctx, id);
  assert.equal(addrs.length, 8, "DrawSnapshot carries the listed verifiers");
  await node.mine(2); // anchor mined: the seed is public now
  const seed = await pc.readContract({ address: ctx.panel.address, abi: ctx.panel.abi, functionName: "seedOf", args: [id], blockTag: "pending" });
  const [atOpen] = await read(ctx.panel, "previewDraw", [id, seed]);
  // The attacker grinds addStake amounts until the live sampler changes the
  // committee in its favour (or at least changes it).
  let delta = 0n;
  for (let d = 1n; d <= 400n; d++) {
    await node.rpc("evm_snapshot", []).then(async (snap) => {
      try {
        await send(attacker, ctx.registry, "addStake", [d * parseEther("0.37")], d * parseEther("0.37"));
        const [live] = await read(ctx.panel, "previewDraw", [id, seed]);
        if (live.join() !== atOpen.join() && live.includes(attacker)) delta = d;
      } finally {
        await node.rpc("evm_revert", [snap]);
      }
    });
    if (delta) break;
  }
  assert.ok(delta > 0n, "found a stake change that steers the live sampler");
  await send(attacker, ctx.registry, "addStake", [delta * parseEther("0.37")], delta * parseEther("0.37"));
  const [live] = await read(ctx.panel, "previewDraw", [id, seed]);
  assert.notDeepEqual(live, atOpen, "the live sampler moved");
  // A tampered snapshot is rejected.
  const forged = [...free];
  forged[0] = forged[0] + 1n;
  await expectRevert(STRANGER(), ctx.panel, "draw", [id, addrs, forged, ops], "BadSnapshot");
  await send(STRANGER(), ctx.panel, "draw", [id, addrs, free, ops]);
  assert.deepEqual((await roundInfo(ctx, id)).members, atOpen, "draw used the snapshot taken at openRound");
  await checkRegistry(ctx, "R-panel-1");
});

test("R-panel-3: party addresses are excluded, and operators are taken from the snapshot and the excluded round's draw", async () => {
  const ctx = await deployStack();
  const [P, O, M2, O2] = [acct[1], acct[2], acct[3], acct[4]];
  // P is linked to a Relay agent owned by O (another key of the same party).
  await send(DEPLOYER(), ctx.relay, "setAgent", [1n, O, P]);
  await registerVerifier(ctx, P, parseEther("1000"), { relayId: 1n });
  for (const v of acct.slice(5, 11)) await registerVerifier(ctx, v, parseEther("1"));
  assert.equal(await read(ctx.registry, "operatorOf", [P]), opOf(O));

  // (a) The escrow now passes party addresses too: excluding P's address
  // keeps P off the committee even though its operator is O.
  const a = (await openRound(ctx, { excludeOps: [opOf(P)], lock: parseEther("0.1") })).id;
  const ia = await drawRound(ctx, a);
  assert.ok(!ia.members.includes(P), "party address excluded");

  // (b) Excluded by operator O at open; P's link is cleared before the draw.
  // The snapshot keeps operator O, so P stays excluded.
  const b = (await openRound(ctx, { excludeOps: [opOf(O)], lock: parseEther("0.1"), subRef: 2n })).id;
  await send(DEPLOYER(), ctx.relay, "setAgent", [1n, O, acct[12]]);
  await send(STRANGER(), ctx.registry, "refreshLink", [P]);
  assert.equal(await read(ctx.registry, "operatorOf", [P]), opOf(P), "link cleared");
  const ib = await drawRound(ctx, b);
  assert.ok(!ib.members.includes(P), "operator change after open does not make a party eligible");

  // (c) excludeRound uses the operators recorded at the earlier draw.
  const ctx2 = await deployStack();
  await send(DEPLOYER(), ctx2.relay, "setAgent", [2n, O2, acct[1]]);
  await send(DEPLOYER(), ctx2.relay, "setAgent", [3n, O2, M2]);
  await registerVerifier(ctx2, acct[1], parseEther("1000"), { relayId: 2n }); // M1, operator O2
  await registerVerifier(ctx2, M2, parseEther("1000"), { relayId: 3n }); // sibling, operator O2
  for (const v of acct.slice(5, 14)) await registerVerifier(ctx2, v, parseEther("1"));
  let r1;
  let i1;
  for (let i = 0; i < 10; i++) {
    r1 = (await openRound(ctx2, { lock: parseEther("0.1"), subRef: BigInt(10 + i) })).id;
    i1 = await drawRound(ctx2, r1);
    if (i1.members.includes(acct[1])) break;
  }
  assert.ok(i1.members.includes(acct[1]), "M1 drawn into round 1");
  // M1's link is cleared after round 1.
  await send(DEPLOYER(), ctx2.relay, "setAgent", [2n, O2, acct[15]]);
  await send(STRANGER(), ctx2.registry, "refreshLink", [acct[1]]);
  const r2 = (await openRound(ctx2, { n: 5, k: 4, lock: parseEther("0.1"), excludeRound: r1, subRef: 99n })).id;
  const i2 = await drawRound(ctx2, r2);
  assert.equal(i2.status, ST_VOTING);
  assert.ok(!i2.members.includes(M2), "a sibling of an earlier member (same recorded operator) is excluded");
  assert.ok(!i2.members.includes(acct[1]), "the earlier member is excluded");
});

test("R-panel-reserve: a round with reserve needs n + max(minPool, reserve) eligible operators", async () => {
  const ctx = await deployStack();
  for (const v of acct.slice(1, 8)) await registerVerifier(ctx, v, parseEther("10")); // 7 operators
  const a = (await openRound(ctx, { reserve: 5 })).id;
  assert.equal((await drawRound(ctx, a)).status, ST_NO_POOL, "3 + 5 = 8 needed, 7 eligible");
  const b = (await openRound(ctx, { subRef: 2n })).id;
  assert.equal((await drawRound(ctx, b)).status, ST_VOTING, "without reserve, max(3, 5) = 5 suffices");
  await registerVerifier(ctx, acct[8], parseEther("10"));
  const c = (await openRound(ctx, { reserve: 5, subRef: 3n })).id;
  assert.equal((await drawRound(ctx, c)).status, ST_VOTING, "8 eligible operators draw");
});

test("R-panel-unbond: a drawn member that unbonds after the seed is public still has its full seat locked, and an overturn reaches it", async () => {
  // Regression for panel-registry-r2-1 and game-theory-r2-01: unbonding
  // stake stays lockable until withdrawn, so requestUnbond between the
  // snapshot and draw() cannot leave a member seated with a zero lock.
  const ctx = await deployStack();
  const vs = acct.slice(1, 9);
  for (const v of vs) await registerVerifier(ctx, v, parseEther("10"));
  const lock = parseEther("1");
  const { id } = await openRound(ctx, { lock });
  await node.mine(2); // anchor mined: the committee can be predicted
  const seed = await pc.readContract({ address: ctx.panel.address, abi: ctx.panel.abi, functionName: "seedOf", args: [id], blockTag: "pending" });
  const [predicted] = await read(ctx.panel, "previewDraw", [id, seed]);
  const [a, b] = predicted;
  // Two predicted members move all their free stake into unbonding first.
  for (const m of [a, b]) await send(m, ctx.registry, "requestUnbond", [await read(ctx.registry, "freeStake", [m])]);
  const info = await drawRound(ctx, id);
  assert.deepEqual(info.members, predicted);
  for (const m of info.members) {
    const [, , , , , seat] = await read(ctx.panel, "vote", [id, m]);
    assert.equal(seat, lock, `${m} has a full seat lock`);
    assert.equal((await memberState(ctx, m)).locked, lock);
  }
  // The unbonded members only got back what was not locked.
  for (const m of [a, b]) assert.equal((await memberState(ctx, m)).unbonding, parseEther("9"));
  await checkRegistry(ctx, "R-panel-unbond after draw");
  await vote(ctx, id, { [a]: PASS, [b]: PASS, [info.members[2]]: FAIL });
  await send(STRANGER(), ctx.escrow, "resolve", [id]);
  const to = acct[15];
  await send(STRANGER(), ctx.escrow, "slashMajority", [id, to, parseEther("0.2"), false]);
  assert.equal(await read(ctx.registry, "owed", [to]), parseEther("0.2"), "restitution reached the unbonded members");
  await checkRegistry(ctx, "R-panel-unbond end");
  // After the delay they withdraw only what was never locked.
  await node.increaseTime(7 * DAY + 1);
  await send(a, ctx.registry, "withdrawUnbonded", []);
  assert.equal((await memberState(ctx, a)).unbonding, 0n);
  await checkRegistry(ctx, "R-panel-unbond withdrawn");
});

test("R-panel-burn: slashMajority with burnRest pays at most cap to `to` and burns the rest of each majority lock to the sink", async () => {
  // Regression for game-theory-r2-03: an overturn the appellant could not
  // have caused takes the whole lock of each wrong majority member.
  const ctx = await deployStack();
  for (const v of acct.slice(1, 7)) await registerVerifier(ctx, v, parseEther("10"));
  const { id } = await openRound(ctx);
  const info = await drawRound(ctx, id);
  const [x, y, z] = info.members;
  await vote(ctx, id, { [x]: PASS, [y]: PASS, [z]: FAIL });
  await send(STRANGER(), ctx.escrow, "resolve", [id]);
  const before = Object.fromEntries(await Promise.all(info.members.map(async (m) => [m, await memberState(ctx, m)])));
  const sinkBefore = await read(ctx.registry, "owed", [SINK]);
  const to = acct[15];
  const cap = LOCK / 2n;
  await send(STRANGER(), ctx.escrow, "slashMajority", [id, to, cap, true]);
  for (const m of [x, y]) {
    const s = await memberState(ctx, m);
    assert.equal(s.stake, before[m].stake - LOCK, "the whole lock is taken");
    assert.equal(s.locked, 0n);
  }
  assert.equal((await memberState(ctx, z)).stake, before[z].stake, "minority untouched");
  assert.equal(await read(ctx.registry, "owed", [to]), cap, "the appellant gets only the cap");
  assert.equal(await read(ctx.registry, "owed", [SINK]), sinkBefore + 2n * LOCK - cap, "the rest is burned");
  await checkRegistry(ctx, "R-panel-burn");
});
