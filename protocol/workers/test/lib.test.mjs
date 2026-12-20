// Worker library units: decode-and-verify tx policy, glob matcher, cursor
// file, argv parsing. Pure (no anvil). UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeFunctionData, parseAbi } from "viem";
import { verifyTx, TxPolicyError } from "../lib/tx.mjs";
import { matchGlob, normalizePath } from "../lib/glob.mjs";
import { readCursor, writeCursor } from "../lib/wake.mjs";
import { parseArgs, splitArgv, accountFromKeyEnv, UsageError } from "../lib/context.mjs";
import { decodeBundle, encodeBundle, encodeShare, decodeShare } from "../lib/hidden.mjs";
import { createFixtureSolver } from "../solvers/fixture-solver.mjs";
import { createRelayWorkspaceSolver, NotImplementedInThisPhase } from "../solvers/relay-workspace.mjs";

const abi = parseAbi(["function commitVote(uint256 roundId, bytes32 h)", "function draw(uint256 roundId)", "function withdraw(address to)"]);
const PANEL = "0x00000000000000000000000000000000000000aa";
const policy = { chainId: 31337, allow: { [PANEL.toLowerCase()]: ["commitVote", "draw"] }, maxValue: 0n, maxGas: 1_000_000n };
const h = `0x${"12".repeat(32)}`;
const intent = { address: PANEL, abi, functionName: "commitVote", args: [7n, h] };
const tx = (o = {}) => ({ to: PANEL, data: encodeFunctionData({ abi, functionName: "commitVote", args: [7n, h] }), value: 0n, gas: 100_000n, chainId: 31337, ...o });

test("verifyTx accepts exactly the intended call", () => {
  const d = verifyTx(tx(), intent, policy);
  assert.equal(d.functionName, "commitVote");
});

test("verifyTx refuses any mismatch with the intent or the policy", () => {
  const bad = (t, i = intent, p = policy) => assert.throws(() => verifyTx(t, i, p), TxPolicyError);
  bad(tx({ chainId: 1 }));
  bad(tx({ to: "0x00000000000000000000000000000000000000bb" }));
  bad(tx({ data: encodeFunctionData({ abi, functionName: "commitVote", args: [8n, h] }) }), intent);
  bad(tx({ data: encodeFunctionData({ abi, functionName: "draw", args: [7n] }) }));
  bad(tx({ value: 1n }));
  bad(tx({ gas: 2_000_000n }));
  bad(tx({ data: "0xdeadbeef" }));
  const wIntent = { address: PANEL, abi, functionName: "withdraw", args: [PANEL] };
  bad({ ...tx(), data: encodeFunctionData({ abi, functionName: "withdraw", args: [PANEL] }) }, wIntent);
});

test("glob matcher", () => {
  assert.ok(matchGlob("test/**", "test/a/b.mjs"));
  assert.ok(matchGlob("test/**", "test"));
  assert.ok(matchGlob("*.lock", "deep/dir/yarn.lock"));
  assert.ok(!matchGlob("/package.json", "sub/package.json"));
  assert.ok(matchGlob("src/**/*.js", "src/x.js"));
  assert.ok(!matchGlob("src/*.js", "src/a/x.js"));
  assert.ok(matchGlob("anything", "../escape"), "a path escaping the tree matches every glob");
  assert.equal(normalizePath("./a//b/./c"), "a/b/c");
  assert.equal(normalizePath("a/../../b"), null);
});

test("cursor file round trip, scoped by chain", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "passpay-cursor-")), "c.json");
  assert.equal(readCursor(f, 31337), null);
  writeCursor(f, 31337, 42n);
  assert.equal(readCursor(f, 31337), 42n);
  assert.equal(readCursor(f, 1), null);
});

test("argv parsing refuses private keys and splits commands without a shell", () => {
  assert.throws(() => parseArgs(["--foo", `0x${"ab".repeat(32)}`]), UsageError);
  assert.throws(() => parseArgs([`${"ab".repeat(32)}`]), UsageError);
  assert.deepEqual(parseArgs(["--commit", "ab".repeat(32)]).flags.commit, "ab".repeat(32));
  assert.deepEqual(parseArgs(["status", "3", "--network", "n.json", "--dry-run"], { booleans: ["dry-run"] }), {
    flags: { network: "n.json", "dry-run": true },
    positionals: ["status", "3"],
  });
  assert.deepEqual(splitArgv(`node --test "a b" 'c;d' e`), ["node", "--test", "a b", "c;d", "e"]);
  assert.throws(() => accountFromKeyEnv(undefined), /--key-env/);
  assert.throws(() => accountFromKeyEnv("K", { K: "nope" }), (e) => e instanceof UsageError && !e.message.includes("nope"));
});

test("hidden bundle and share payload formats", () => {
  const b = encodeBundle({ argv: ["node", "--test", "hidden/h.mjs"], files: { "hidden/h.mjs": "x" } });
  assert.deepEqual(decodeBundle(b).files, { "hidden/h.mjs": "x" });
  assert.throws(() => decodeBundle(encodeBundle({ argv: ["node"], files: { "../evil": "x" } })));
  assert.throws(() => decodeBundle(encodeBundle({ argv: ["node"], files: { ".git/config": "x" } })));
  const s = decodeShare(encodeShare({ key: new Uint8Array(32).fill(1), cid: "bafk", salt: `0x${"02".repeat(32)}` }));
  assert.equal(s.cid, "bafk");
  assert.equal(s.key.length, 32);
});

test("solvers: fixture picks by repo then test id; relay-workspace is a documented stub", async () => {
  const s = createFixtureSolver({ byRepo: { "/r1": "correct" }, byTest: { "sum adds": "public-only" } });
  const t = (url) => ({ repo: { url }, test: { requiredTests: ["sum adds"] } });
  assert.match(await s.solve(t("/r1")), /\+  return a \+ b;/);
  assert.match(await s.solve(t("/r2")), /if \(a === 2/);
  assert.equal(await createFixtureSolver().solve(t("/r2")), null);
  await assert.rejects(createRelayWorkspaceSolver({}).solve(t("/r1"), "/tmp"), NotImplementedInThisPhase);
});

// ---------------------------------------------------------------------------
// Regression tests for the round-1 review (offchain-r1-05, offchain-r1-06,
// game-theory-r1-02 and game-theory-r1-03).
// ---------------------------------------------------------------------------
import { prerunAllowed } from "../provider.mjs";
import { isAppealOfPublicOnly, openHiddenShare, unusableTermsResult } from "../verifier.mjs";
import runnerLocal from "../runner-local.mjs";
import { encryptPatch, newKey } from "../../sdk/seal.mjs";
import { VERDICT } from "../../sdk/verdict.mjs";

test("R-offchain-05: the provider never pre-runs poster commands on the unsandboxed local runner by default", () => {
  assert.equal(prerunAllowed(runnerLocal, {}).ok, false);
  assert.equal(prerunAllowed(undefined, { prerun: true }).ok, false);
  assert.equal(prerunAllowed({ name: "runner-local", run() {} }, {}).ok, false);
  assert.equal(prerunAllowed(runnerLocal, { unsafeLocalPrerun: true }).ok, true, "explicit opt-in (tests)");
  assert.equal(prerunAllowed({ name: "runner-docker", run() {} }, {}).ok, true);
  assert.equal(prerunAllowed({ name: "runner-docker", run() {} }, { prerun: false }).ok, false);
});

test("R-offchain-06: a transient store error on the hidden bundle waits until the margin", async () => {
  const K = newKey();
  const { ciphertext } = encryptPatch(K, new TextEncoder().encode("bundle"));
  const payload = encodeShare({ key: K, cid: "bafkreitest", salt: `0x${"07".repeat(32)}` });
  let calls = 0;
  const flaky = { get: async () => { calls++; if (calls === 1) throw new Error("ECONNRESET"); return ciphertext; } };
  assert.deepEqual(await openHiddenShare(payload, { store: flaky, marginReached: false }), { wait: true }, "transient error: wait");
  const ok = await openHiddenShare(payload, { store: flaky, marginReached: false });
  assert.equal(new TextDecoder().decode(ok.bundle.bytes), "bundle", "fetched on retry");
  const down = { get: async () => { throw new Error("down"); } };
  assert.deepEqual(await openHiddenShare(payload, { store: down, marginReached: true }), { bundle: null }, "missing at the margin");
  const wrongKey = encodeShare({ key: newKey(), cid: "bafkreitest", salt: `0x${"07".repeat(32)}` });
  assert.deepEqual(await openHiddenShare(wrongKey, { store: { get: async () => ciphertext }, marginReached: false }), { bundle: null }, "definite failure counts as missing at once");
});

test("R-gt-02/03: appeals of PASS_PUBLIC_ONLY ignore the bundle; unusable terms vote FLAKY instead of abstaining", () => {
  assert.equal(isAppealOfPublicOnly({ round2: 9n, verdict: VERDICT.PASS_PUBLIC_ONLY }, 9n), true);
  assert.equal(isAppealOfPublicOnly({ round2: 9n, verdict: VERDICT.PASS }, 9n), false);
  assert.equal(isAppealOfPublicOnly({ round2: 9n, verdict: VERDICT.PASS_PUBLIC_ONLY }, 8n), false, "round 1 keeps the bundle");
  assert.equal(isAppealOfPublicOnly({ round2: 0n, verdict: VERDICT.PASS_PUBLIC_ONLY }, 0n), false);
  const v = unusableTermsResult();
  assert.equal(v.verdict, VERDICT.FLAKY);
  assert.equal(v.reason, "terms_unavailable");
});

// ---------------------------------------------------------------------------
// Regression tests for the round-2 review (game-theory-r2-02, game-theory-r2-03,
// offchain-r2-03, offchain-r2-04).
// ---------------------------------------------------------------------------
import { appealUsesBundle, createVerifier, inputFaultVerdict, pickVerifierRunner } from "../verifier.mjs";
import { decodeFunctionData, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadAbis as loadWorkerAbis } from "./../lib/context.mjs";

test("R-gt-r2-02: an appeal of PASS_PUBLIC_ONLY uses the bundle when it was shared to round 1 before its commit end", () => {
  const sub = { round1: 4n, round2: 9n, verdict: VERDICT.PASS_PUBLIC_ONLY };
  assert.equal(appealUsesBundle(sub, 9n, { round1ShareTimes: [100n], round1CommitEnd: 150n }), true, "delivered in time");
  assert.equal(appealUsesBundle(sub, 9n, { round1ShareTimes: [200n], round1CommitEnd: 150n }), false, "shared too late");
  assert.equal(appealUsesBundle(sub, 9n, { round1ShareTimes: [], round1CommitEnd: 150n }), false, "never shared to round 1");
  assert.equal(appealUsesBundle({ ...sub, verdict: VERDICT.PASS }, 9n, {}), true, "appeal of a full PASS");
  assert.equal(appealUsesBundle(sub, 4n, {}), true, "round 1 itself");
});

test("R-gt-r2-03: a provider input fault is FLAKY in round 1 and the provider's appeal, FAIL in the buyer's appeal", () => {
  const provider = "0x00000000000000000000000000000000000000a1";
  const buyer = "0x00000000000000000000000000000000000000b1";
  assert.equal(inputFaultVerdict({ round2: 0n, appellant: "0x0000000000000000000000000000000000000000", provider }, 4n), VERDICT.FLAKY);
  assert.equal(inputFaultVerdict({ round2: 9n, appellant: provider, provider }, 9n), VERDICT.FLAKY);
  assert.equal(inputFaultVerdict({ round2: 9n, appellant: buyer, provider }, 9n), VERDICT.FAIL);
  assert.equal(inputFaultVerdict({ round2: 9n, appellant: buyer, provider }, 4n), VERDICT.FLAKY, "round 1 of an appealed sub");
});

test("R-offchain-r2-04: the verifier CLI defaults to runner-docker and refuses runner-local without --unsafe-local-runner", async () => {
  assert.equal((await pickVerifierRunner({})).name, "runner-docker");
  await assert.rejects(pickVerifierRunner({ runner: "local" }), /unsafe-local-runner/);
  assert.equal((await pickVerifierRunner({ runner: "local", "unsafe-local-runner": true })).name, "runner-local");
  await assert.rejects(pickVerifierRunner({ runner: "bogus" }), /docker or local/);
});

test("R-offchain-r2-03: a long evaluation of one round does not hold up the commit of another", async () => {
  const abis = await loadWorkerAbis();
  const addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
  const network = { chainId: 31337, contracts: { escrow: addr(0xe1), panel: addr(0xe2), registry: addr(0xe3), ledger: addr(0xe4) } };
  const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const NOW = 1_000_000n;
  const BASE = (1n << 128n) - 1n;
  const commits = new Map();
  const panelAbi = abis.VerifierPanel;
  const publicClient = {
    getBlockNumber: async () => 0n,
    getLogs: async () => [],
    getBlock: async () => ({ number: 0n, timestamp: NOW }),
    getChainId: async () => 31337,
    readContract: async ({ functionName, args }) => {
      const id = BigInt(args?.[0] ?? 0n);
      if (functionName === "roundInfo") return [1, 0, 0n, NOW + 600n, NOW + 1200n, [account.address, addr(7), addr(8)]];
      if (functionName === "vote") return [commits.get(id) ?? zeroHash, 0, zeroHash, false, true, 0n];
      if (functionName === "roundJob") return id;
      if (functionName === "roundParams") return [BASE + id, addr(9), 3, 2, 1n, 0n, 600, 600, 0n, []];
      throw new Error(`unexpected read ${functionName}`);
    },
    simulateContract: async () => ({}),
    estimateGas: async () => 100_000n,
    waitForTransactionReceipt: async ({ hash }) => ({ status: "success", transactionHash: hash }),
  };
  const walletClient = {
    account,
    sendTransaction: async (tx) => {
      const { functionName, args } = decodeFunctionData({ abi: panelAbi, data: tx.data });
      if (functionName === "commitVote") commits.set(BigInt(args[0]), args[1]);
      return `0x${"ab".repeat(32)}`;
    },
  };
  let release;
  const gate = new Promise((r) => (release = r));
  const runner = {
    name: "stub",
    run: async ({ terms }) => {
      if (terms.slow) await gate;
      return { verdict: VERDICT.FAIL, reason: "tests_failed", runs: [], logs: "" };
    },
  };
  const v = await createVerifier({
    network, abis, publicClient, walletClient, runner, keeper: false, encSecretKey: new Uint8Array(32).fill(3),
    store: { put: async () => "bafkreistub", get: async () => new Uint8Array() },
    termsLoader: async (jobId) => ({ slow: BigInt(jobId) === 1n, repo: { url: "/x", commit: "a".repeat(40) } }),
    log: () => {},
  });
  v.rounds.set("1", { roundId: 1n, members: [account.address], done: false });
  v.rounds.set("2", { roundId: 2n, members: [account.address], done: false });
  const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("tick blocked")), ms))]);
  for (let i = 0; i < 20 && !commits.has(2n); i++) {
    await within(v.tick(), 3000);
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(commits.has(2n), "round 2 committed while round 1 is still being evaluated");
  assert.ok(!commits.has(1n));
  release();
  await v.idle();
  await within(v.tick(), 3000);
  assert.ok(commits.has(1n), "round 1 commits once its run ends");
});
