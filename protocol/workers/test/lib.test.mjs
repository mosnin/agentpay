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
