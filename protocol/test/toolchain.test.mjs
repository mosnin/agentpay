// U1 toolchain acceptance tests. LOCAL ANVIL ONLY (port 18547 unless
// PASSPAY_TEST_PORT_TOOLCHAIN is set).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeFunctionData, parseEther, zeroAddress } from "viem";
import { startAnvil } from "./lib/anvil.mjs";
import { ensureBuilt, load, loadAbis, repoRoot } from "./lib/build.mjs";
import { assertConservation, assetBalance, sumMapping } from "./lib/assert-conservation.mjs";
import { CORE, MissingArtifactsError, deployProtocol, planDeployment } from "../scripts/deploy.mjs";
import { collectTests } from "../scripts/run-tests.mjs";

const COMPILE = path.join(repoRoot, "contracts/scripts/compile.mjs");

function compileDirs(srcDirs, outDir, extra = []) {
  return spawnSync(
    process.execPath,
    [COMPILE, ...srcDirs.flatMap((d) => ["--src", d]), "--out", outDir, ...extra],
    { cwd: repoRoot, encoding: "utf8" },
  );
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `passpay-${prefix}-`));
}

let node;
before(async () => {
  ensureBuilt();
  node = await startAnvil({ name: "toolchain" });
});
after(async () => {
  await node?.stop();
});

test("protocol build emits abi.json with the U1 contracts and the frozen interfaces", () => {
  const abis = loadAbis();
  for (const n of [
    "PassToken", "FeeToken", "ReentrantReceiver",
    "IRelayView", "IAgentInferenceSponsor", "IBondRegistry", "IVerifierPanel",
    "IReputationLedger", "IRelaySink", "IPassEscrow",
  ])
    assert.ok(Array.isArray(abis[n]), `abi.json is missing ${n}`);
  const openRound = abis.IVerifierPanel.find((f) => f.name === "openRound");
  assert.deepEqual(
    openRound.inputs.map((i) => `${i.type} ${i.name}`),
    [
      "uint256 subRef", "uint8 n", "uint8 k", "uint128 lockPerSeat", "address payer",
      "bytes32[] excludeOps", "uint256 excludeRound", "uint32 commitWindow", "uint32 revealWindow",
      // Review fix (appeal reserve): see README "Review fixes (round 1)" item 3.
      "uint8 reserve",
    ],
  );
  const slash = abis.IVerifierPanel.find((f) => f.name === "slashMajority");
  assert.deepEqual(slash.inputs.map((i) => `${i.type} ${i.name}`), ["uint256 roundId", "address to", "uint256 cap", "bool burnRest"]); // round 2 review fixes
  const get = abis.IRelayView.find((f) => f.name === "get");
  assert.equal(get.outputs[0].components.length, 10, "Relay Agent struct has 10 fields");
  assert.equal(get.outputs[0].components[3].components.length, 9, "Relay Terms struct has 9 fields");
});

test("(a) compile.mjs rejects runtime bytecode over 24576 bytes", () => {
  const src = tmpDir("big");
  const out = tmpDir("big-out");
  const blob = "ab".repeat(25_000);
  fs.writeFileSync(
    path.join(src, "Big.sol"),
    `// SPDX-License-Identifier: MIT\npragma solidity 0.8.30;\ncontract TooBig {\n  function blob() external pure returns (bytes memory) { return hex"${blob}"; }\n}\n`,
  );
  const r = compileDirs([src], out);
  assert.notEqual(r.status, 0, "compile must fail");
  assert.match(r.stderr, /exceeds 24576/);
  assert.match(r.stderr, /TooBig/);
  assert.ok(!fs.existsSync(path.join(out, "TooBig.json")), "no artifact is written on failure");
});

test("(b) compile.mjs rejects a duplicate contract name across files", () => {
  const src = tmpDir("dup");
  const out = tmpDir("dup-out");
  const body = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.30;\ncontract Dup { uint256 public x; }\n";
  fs.writeFileSync(path.join(src, "A.sol"), body);
  fs.writeFileSync(path.join(src, "B.sol"), body);
  const r = compileDirs([src], out);
  assert.notEqual(r.status, 0, "compile must fail");
  assert.match(r.stderr, /duplicate contract name Dup/);
});

test("compile.mjs protocol mode keys sources by path and writes the artifact shape", () => {
  const src = tmpDir("ok");
  const out = tmpDir("ok-out");
  fs.writeFileSync(
    path.join(src, "Ok.sol"),
    "// SPDX-License-Identifier: MIT\npragma solidity 0.8.30;\ncontract Ok { function f() external pure returns (uint256) { return 7; } }\n",
  );
  const r = compileDirs([src], out, ["--via-ir", "--evm", "paris"]);
  assert.equal(r.status, 0, r.stderr);
  const art = JSON.parse(fs.readFileSync(path.join(out, "Ok.json"), "utf8"));
  assert.deepEqual(Object.keys(art), ["contractName", "source", "compiler", "abi", "bytecode", "deployedBytecode"]);
  assert.match(art.compiler, /^0\.8\.30/);
  assert.ok(art.source.endsWith("Ok.sol"));
  assert.ok(JSON.parse(fs.readFileSync(path.join(out, "abi.json"), "utf8")).Ok);
});

test("(c) PassToken deploys and mints; FeeToken delivers less than the amount sent", async () => {
  const [a, b] = node.accounts;
  const PassToken = load("PassToken");
  const token = await node.deploy(PassToken, ["Pass USD", "pUSD", 6]);
  await node.write(a, { address: token, abi: PassToken.abi, functionName: "mint", args: [a, 1_000_000n] });
  assert.equal(await assetBalance(node.publicClient, token, a), 1_000_000n);
  await node.write(a, { address: token, abi: PassToken.abi, functionName: "transfer", args: [b, 250_000n] });
  assert.equal(await assetBalance(node.publicClient, token, b), 250_000n);

  // Blocklist: transfers to a blocked address revert.
  await node.write(a, { address: token, abi: PassToken.abi, functionName: "setBlocked", args: [b, true] });
  await assert.rejects(
    node.write(a, { address: token, abi: PassToken.abi, functionName: "transfer", args: [b, 1n] }),
    /Blocked/,
  );

  const FeeToken = load("FeeToken");
  const fee = await node.deploy(FeeToken, [100n]); // 1%
  await node.write(a, { address: fee, abi: FeeToken.abi, functionName: "mint", args: [a, parseEther("10")] });
  const sent = parseEther("1");
  await node.write(a, { address: fee, abi: FeeToken.abi, functionName: "transfer", args: [b, sent] });
  const got = await assetBalance(node.publicClient, fee, b);
  assert.ok(got < sent, `FeeToken delivered ${got}, expected less than ${sent}`);
  assert.equal(got, sent - sent / 100n);
});

test("(d) increaseTime moves block.timestamp; mine, snapshot and revert work", async () => {
  const t0 = await node.now();
  await node.increaseTime(3600);
  const t1 = await node.now();
  assert.ok(t1 >= t0 + 3600n, `timestamp ${t1} did not advance 3600s from ${t0}`);

  const b0 = await node.publicClient.getBlockNumber();
  await node.mine(5);
  assert.equal(await node.publicClient.getBlockNumber(), b0 + 5n);

  const snap = await node.snapshot();
  await node.mine(3);
  await node.revert(snap);
  assert.equal(await node.publicClient.getBlockNumber(), b0 + 5n);
});

test("ReentrantReceiver re-enters its target from receive()", async () => {
  const [owner] = node.accounts;
  const R = load("ReentrantReceiver");
  const r = await node.deploy(R, []);
  // Arm it to call itself.sweep() on receipt: the inner call is not from the
  // owner, so it fails and the outer transfer still succeeds.
  const sweepData = encodeFunctionData({ abi: R.abi, functionName: "sweep", args: [owner] });
  await node.write(owner, { address: r, abi: R.abi, functionName: "arm", args: [r, sweepData] });
  const hash = await node.wallet(owner).sendTransaction({ to: r, value: 1000n });
  await node.publicClient.waitForTransactionReceipt({ hash });
  assert.equal(await node.read({ address: r, abi: R.abi, functionName: "attempts" }), 1n);
  assert.equal(await node.read({ address: r, abi: R.abi, functionName: "lastReentryOk" }), false);
  assert.equal(await node.read({ address: r, abi: R.abi, functionName: "received" }), 1000n);
});

test("assertConservation passes on an exact sum and fails with a breakdown otherwise", async () => {
  const [a, b, c] = node.accounts;
  const PassToken = load("PassToken");
  const token = await node.deploy(PassToken, ["T", "T", 18]);
  await node.write(a, { address: token, abi: PassToken.abi, functionName: "mint", args: [c, 70n] });
  await node.write(a, { address: token, abi: PassToken.abi, functionName: "mint", args: [b, 30n] });
  const owedLike = await sumMapping(node.publicClient, {
    address: token, abi: PassToken.abi, accounts: [b, b, a], functionName: "balanceOf",
  });
  assert.equal(owedLike, 30n, "duplicate accounts are counted once");
  await assertConservation(node.publicClient, { holder: c, asset: token, parts: { owed: 50n, held: [10n, 10n] } });
  await assert.rejects(
    assertConservation(node.publicClient, { holder: c, asset: token, parts: { owed: 1n } }),
    /liabilities sum to 1/,
  );
  const ethBal = await node.publicClient.getBalance({ address: c });
  await assertConservation(node.publicClient, { holder: c, asset: zeroAddress, parts: { all: ethBal } });
});

test("deploy.mjs predicts nonce addresses and reports missing artifacts clearly", async () => {
  const deployer = node.accounts[0];
  const plan = planDeployment({ deployer, nonce: 10, sink: true, grants: true });
  const plain = planDeployment({ deployer, nonce: 11 });
  assert.equal(plan.registry, plain.registry, "sink takes nonce n-1, registry stays at n");
  assert.equal(new Set(Object.values(plan)).size, 6);

  const loadOrNull = (n) => {
    const f = path.join(repoRoot, "protocol/contracts/artifacts", `${n}.json`);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
  };
  const missing = CORE.filter((n) => !loadOrNull(n));
  if (missing.length === 0) return; // U2 and U3 have landed; integration tests cover the real deploy.
  const loader = Object.assign(loadOrNull, { dir: "protocol/contracts/artifacts" });
  await assert.rejects(
    deployProtocol({ publicClient: node.publicClient, walletClient: node.wallet(0), artifacts: loader }),
    (e) => e instanceof MissingArtifactsError && missing.every((n) => e.message.includes(n)),
  );
});

test("run-tests.mjs collects existing protocol test files", () => {
  const files = collectTests();
  assert.ok(files.includes("protocol/test/toolchain.test.mjs"));
  for (const f of files) assert.ok(fs.existsSync(path.join(repoRoot, f)));
});
