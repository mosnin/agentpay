// events.mjs (bounded scans, pinned failover transport), contracts.mjs and
// indexer.mjs against a LOCAL ANVIL ONLY node (port 18553 unless
// PASSPAY_TEST_PORT_SDK is set). A tiny emitter contract is compiled into a
// temp dir with contracts/scripts/compile.mjs, so this suite does not depend
// on U2/U3 contracts. It also cross-checks commitHash and hiddenTestsCommit
// against Solidity's abi.encode.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPublicClient, keccak256, parseAbiItem, toHex } from "viem";
import { startAnvil } from "../../test/lib/anvil.mjs";
import { ensureBuilt, loadAbis, repoRoot } from "../../test/lib/build.mjs";
import { AnchorMismatchError, makeFailoverTransport, scanLogs } from "../events.mjs";
import { AbiError, checkAbiNames, getContracts, loadArtifacts, parseEvents, READ_FUNCTIONS } from "../contracts.mjs";
import { buildSnapshot, verifySnapshot } from "../indexer.mjs";
import { commitHash } from "../verdict.mjs";
import { hiddenTestsCommit } from "../terms.mjs";

const PORT = Number(process.env.PASSPAY_TEST_PORT_SDK ?? 18553);

const EMITTER = `// SPDX-License-Identifier: MIT
// Test-only event emitter for the SDK suite. LOCAL ANVIL ONLY.
pragma solidity 0.8.30;

contract SdkEmitter {
    event Ping(uint256 indexed seq, uint256 blockNo, bytes32 tag);
    uint256 public seq;

    function ping(uint256 n, bytes32 tag) external {
        for (uint256 i = 0; i < n; i++) emit Ping(seq++, block.number, tag);
    }

    function commitOf(uint256 roundId, address member, uint8 verdict, bytes32 resultHash, bytes32 salt)
        external pure returns (bytes32)
    {
        return keccak256(abi.encode(roundId, member, verdict, resultHash, salt));
    }

    function hiddenCommit(bytes32 salt, bytes32 bundleSha256) external pure returns (bytes32) {
        return keccak256(abi.encode(salt, bundleSha256));
    }
}
`;

let node;
let other;
let emitter;
let art;
let deployBlock;
let expectedSeqs = [];
let headBlock;

before(async () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-sdk-src-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-sdk-out-"));
  fs.writeFileSync(path.join(src, "SdkEmitter.sol"), EMITTER);
  const r = spawnSync(process.execPath, ["contracts/scripts/compile.mjs", "--src", src, "--out", out], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  art = JSON.parse(fs.readFileSync(path.join(out, "SdkEmitter.json"), "utf8"));
  node = await startAnvil({ port: PORT });
  console.log(`# local anvil only: ${node.url}`);
  emitter = await node.deploy(art);
  deployBlock = await node.publicClient.getBlockNumber();
  // Spread events over > 5,000 blocks, including several per block and some
  // exactly on 2,000-block boundaries of the scan.
  const gaps = [1, 1999, 1, 640, 1360, 2, 997, 3, 1, 0];
  let seq = 0;
  for (let i = 0; i < gaps.length; i++) {
    if (gaps[i] > 0) await node.mine(gaps[i]);
    const n = (i % 3) + 1;
    await node.write(0, { address: emitter, abi: art.abi, functionName: "ping", args: [BigInt(n), toHex(i, { size: 32 })] });
    for (let k = 0; k < n; k++) expectedSeqs.push(seq++);
  }
  await node.mine(10);
  headBlock = await node.publicClient.getBlockNumber();
  assert.ok(headBlock - deployBlock >= 5000n, `span ${headBlock - deployBlock}`);
});

after(async () => {
  await other?.stop();
  await node?.stop();
});

const PING = parseAbiItem("event Ping(uint256 indexed seq, uint256 blockNo, bytes32 tag)");

test("scanLogs over 5,000+ blocks in 2,000-block steps returns every event in order", async () => {
  const ranges = [];
  const logs = await scanLogs({
    client: node.publicClient,
    address: emitter,
    events: [PING],
    fromBlock: deployBlock,
    toBlock: headBlock,
    step: 2000,
    onRange: (a, b) => ranges.push([a, b]),
  });
  assert.deepEqual(logs.map((l) => Number(l.args.seq)), expectedSeqs);
  for (const l of logs) assert.equal(l.args.blockNo, l.blockNumber);
  const span = headBlock - deployBlock + 1n;
  assert.equal(ranges.length, Number((span + 1999n) / 2000n));
  for (const [a, b] of ranges) assert.ok(b - a + 1n <= 2000n);
  assert.equal(ranges[0][0], deployBlock);
  assert.equal(ranges.at(-1)[1], headBlock);
  for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i][0], ranges[i - 1][1] + 1n, "contiguous, no gaps");
});

test("scanLogs retries transient errors and narrows the range when a provider caps it", async () => {
  let calls = 0;
  const flaky = {
    getBlockNumber: () => node.publicClient.getBlockNumber(),
    getLogs: async (args) => {
      calls++;
      if (calls % 3 === 1) throw new Error("socket hang up");
      if (args.toBlock - args.fromBlock + 1n > 1000n) throw new Error("query exceeds max block range 1000");
      return node.publicClient.getLogs(args);
    },
  };
  const logs = await scanLogs({ client: flaky, address: emitter, events: [PING], fromBlock: deployBlock, step: 2000, retryDelayMs: 1 });
  assert.deepEqual(logs.map((l) => Number(l.args.seq)), expectedSeqs);
});

async function anchorFor(client) {
  const block = await client.getBlock({ blockNumber: deployBlock });
  const code = await client.getCode({ address: emitter });
  return {
    chainId: 31337,
    deploymentBlock: Number(deployBlock),
    deploymentBlockHash: block.hash,
    contracts: { escrow: emitter },
    codeHashes: { escrow: keccak256(code) },
  };
}

test("failover transport rejects an RPC with a wrong deploymentBlockHash", async () => {
  const anchor = await anchorFor(node.publicClient);
  const good = createPublicClient({ transport: makeFailoverTransport([node.url], anchor) });
  assert.equal(await good.getBlockNumber(), await node.publicClient.getBlockNumber());

  const wrong = createPublicClient({
    transport: makeFailoverTransport([node.url], { ...anchor, deploymentBlockHash: `0x${"12".repeat(32)}` }),
  });
  await assert.rejects(wrong.getBlockNumber(), (e) => {
    const chain = [];
    for (let c = e; c; c = c.cause) chain.push(c);
    return chain.some((c) => c instanceof AnchorMismatchError && /deploymentBlockHash/.test(c.message));
  });

  const badCode = createPublicClient({
    transport: makeFailoverTransport([node.url], { ...anchor, codeHashes: { escrow: `0x${"00".repeat(32)}` } }),
  });
  await assert.rejects(badCode.getBlockNumber(), /no RPC endpoint matching the pinned deployment/);

  // A second chain with the same chainId but a different history is skipped in favor of the pinned one.
  other = await startAnvil({});
  await other.mine(Number(deployBlock) + 5);
  const transport = makeFailoverTransport([other.url, node.url], anchor);
  const client = createPublicClient({ transport });
  assert.equal(await client.getBlockNumber(), await node.publicClient.getBlockNumber());
  assert.equal(client.transport.activeUrl(), new URL(node.url).href);
  assert.ok(client.transport.peers[0].lastError instanceof AnchorMismatchError);
  // Reads keep working through the pinned endpoint, including logs and calls.
  const logs = await scanLogs({ client, address: emitter, events: [PING], fromBlock: deployBlock, step: 2000 });
  assert.equal(logs.length, expectedSeqs.length);
  // Signing methods are refused; only stateless reads and raw signed txs pass.
  await assert.rejects(client.request({ method: "eth_sendTransaction", params: [{}] }), /not available on the pinned failover transport/);
  assert.throws(() => makeFailoverTransport(["http://example.com:8545"], anchor), /HTTPS or loopback/);
});

test("commitHash and hiddenTestsCommit equal Solidity's keccak256(abi.encode(...))", async () => {
  const voter = node.accounts[3];
  const rh = keccak256(toHex("result"));
  const salt = keccak256(toHex("salt"));
  for (const [roundId, verdict] of [[1n, 1], [2n ** 200n, 4], [0n, 3]]) {
    const onchain = await node.read({ address: emitter, abi: art.abi, functionName: "commitOf", args: [roundId, voter, verdict, rh, salt] });
    assert.equal(commitHash(roundId, voter, verdict, rh, salt), onchain);
  }
  const bundle = new TextEncoder().encode("hidden bundle");
  const { createHash } = await import("node:crypto");
  const sha = `0x${createHash("sha256").update(bundle).digest("hex")}`;
  const onchain = await node.read({ address: emitter, abi: art.abi, functionName: "hiddenCommit", args: [salt, sha] });
  assert.equal(hiddenTestsCommit(salt, bundle), onchain);
});

test("contracts.mjs: clear error when abi.json is missing; bindings, helpers and decoding", async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-noabi-"));
  await assert.rejects(loadArtifacts(empty), (e) => e instanceof AbiError && /not found/.test(e.message) && /npm run protocol:build/.test(e.message));
  const abis = { PassEscrow: art.abi };
  const net = { contracts: { escrow: emitter, registry: "0x0000000000000000000000000000000000000000" } };
  const c = await getContracts({ publicClient: node.publicClient, walletClient: node.wallets[1], network: net, abis });
  assert.deepEqual(Object.keys(c.contracts), ["escrow"]);
  const before = await c.read("escrow", "seq");
  const { receipt, events } = await c.send("escrow", "ping", [2n, toHex(99, { size: 32 })]);
  assert.equal(receipt.status, "success");
  assert.equal(parseEvents(events, "Ping").length, 2);
  assert.equal(parseEvents(receipt, "Ping", abis).length, 2);
  assert.equal(await c.read("escrow", "seq"), before + 2n);
  await assert.rejects(c.send("escrow", "postJob", []), /PassEscrow ABI has no function postJob/);
  await assert.rejects(c.read("registry", "stakeOf", []), /network has no registry contract/);
  await assert.rejects(getContracts({ publicClient: node.publicClient, network: { contracts: { panel: emitter } }, abis }), /abi.json has no VerifierPanel/);
  expectedSeqs.push(expectedSeqs.length, expectedSeqs.length + 1);
});

test("contracts.mjs names agree with the protocol abi.json (every contract that has landed)", () => {
  ensureBuilt();
  const abis = loadAbis();
  assert.deepEqual(checkAbiNames(abis), {}, "function or event names drifted from the Contracts spec");
  // The frozen PassTypes interfaces already carry some of the names the SDK reads.
  const panelFns = new Set(abis.IVerifierPanel.map((x) => x.name));
  assert.ok(panelFns.has("roundInfo") && READ_FUNCTIONS.panel.includes("roundInfo"));
  const regFns = new Set(abis.IBondRegistry.map((x) => x.name));
  for (const f of ["stakeOf", "freeStake", "encKey", "operatorOf", "relayAgentOf", "verifierCount", "verifierAt"]) {
    assert.ok(regFns.has(f), f);
    assert.ok(READ_FUNCTIONS.registry.includes(f), f);
  }
});

test("indexer: buildSnapshot anchors to a block and verifySnapshot checks it against RPC", async () => {
  const network = { chainId: 31337, contracts: { escrow: emitter }, deploymentBlock: Number(deployBlock) };
  const abis = { PassEscrow: art.abi };
  const snap = await buildSnapshot({ client: node.publicClient, network, abis });
  assert.equal(snap.eventCount, expectedSeqs.length);
  assert.equal(snap.lastEvents.length, 20);
  assert.deepEqual(await verifySnapshot(node.publicClient, snap, { network, abis }), { ok: true });
  const forged = { ...snap, anchorHash: `0x${"34".repeat(32)}` };
  assert.equal((await verifySnapshot(node.publicClient, forged, { abis })).ok, false);
  const fakeEvent = { ...snap, lastEvents: [{ ...snap.lastEvents[0], transactionHash: `0x${"56".repeat(32)}` }] };
  assert.match((await verifySnapshot(node.publicClient, fakeEvent, { abis })).reason, /not found onchain/);
  assert.match((await verifySnapshot(node.publicClient, { ...snap, eventCount: snap.eventCount - 1 }, { abis })).reason, /eventCount does not match/);
  assert.equal((await verifySnapshot(other.publicClient, snap, { abis })).ok, false, "another chain cannot vouch for it");
});
