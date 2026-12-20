// runner-local (TEST ONLY) and runner-docker against a temp git repo
// materialized from fixtures/sum-repo. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VERDICT } from "../../sdk/verdict.mjs";
import { validateTerms } from "../../sdk/terms.mjs";
import { run, parseTap, parseNumstatZ, diffHeaderPaths, execArgv, strippedEnv } from "../runner-local.mjs";
import { dockerAvailable, dockerArgv, run as runDocker } from "../runner-docker.mjs";
import { matchGlob } from "../lib/glob.mjs";
import { materializeRepo, fixtureTerms, readPatch, hiddenFixture } from "./lib/sum-repo.mjs";

let repo;
let hidden;
let terms;

before(() => {
  repo = materializeRepo("buggy");
  hidden = hiddenFixture();
  terms = fixtureTerms({ url: repo.dir, commit: repo.commit, hiddenHash: hidden.hash });
  assert.deepEqual(validateTerms(terms).errors, [], "fixture terms are valid");
});

test("baseline (no patch) at the buggy commit is FAIL on all 3 runs", async () => {
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: null, terms });
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.equal(r.runs.length, 3);
  for (const s of r.runs) assert.equal(s["sum adds"], "fail");
  assert.match(r.logs, /TEST ONLY/);
});

test("baseline at an already-fixed commit is PASS", async () => {
  const fixed = materializeRepo("fixed");
  const t = fixtureTerms({ url: fixed.dir, commit: fixed.commit });
  const r = await run({ repoDir: fixed.dir, commit: fixed.commit, patch: null, terms: t });
  assert.equal(r.verdict, VERDICT.PASS);
});

test("the correct patch with the hidden bundle is PASS", async () => {
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: readPatch("correct"), terms, hiddenBundle: hidden });
  assert.equal(r.verdict, VERDICT.PASS, r.logs);
  assert.equal(r.hidden, "present");
  for (const s of r.runs) assert.deepEqual(s, { "sum adds": "pass", "(hidden)": "pass" });
});

test("the correct patch without hidden terms is PASS", async () => {
  const t = fixtureTerms({ url: repo.dir, commit: repo.commit });
  const r = await run({ repoUrl: repo.dir, commit: repo.commit, patch: readPatch("correct"), terms: t });
  assert.equal(r.verdict, VERDICT.PASS);
});

test("a patch editing test/sum.test.mjs (protected) is FAIL protected_path", async () => {
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: readPatch("protected"), terms, hiddenBundle: hidden });
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.equal(r.reason, "protected_path");
  assert.match(r.detail, /test\/sum\.test\.mjs/);
  assert.equal(r.runs.length, 0, "no test ran");
});

test("a rename into a protected path and a path escaping the tree are rejected", async () => {
  const rename = [
    "diff --git a/src/sum.js b/test/sum.js",
    "similarity index 100%",
    "rename from src/sum.js",
    "rename to test/sum.js",
    "",
  ].join("\n");
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: rename, terms });
  assert.equal(r.reason, "protected_path");
  const escape = readPatch("correct").replaceAll("src/sum.js", "../outside.js");
  const r2 = await run({ repoDir: repo.dir, commit: repo.commit, patch: escape, terms });
  assert.equal(r2.verdict, VERDICT.FAIL);
  assert.ok(["protected_path", "apply_failed"].includes(r2.reason), r2.reason);
});

test("an oversize patch is FAIL patch_too_large", async () => {
  const big = readPatch("correct").replace("+  return a + b;", `+  return a + b; // ${"x".repeat(5000)}`);
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: big, terms, hiddenBundle: hidden });
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.equal(r.reason, "patch_too_large");
});

test("a malformed patch is FAIL apply_failed", async () => {
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: "not a diff\n", terms });
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.equal(r.reason, "apply_failed");
});

test("public pass but hidden fail: FAIL with the bundle, PASS_PUBLIC_ONLY without it", async () => {
  const patch = readPatch("public-only");
  const withBundle = await run({ repoDir: repo.dir, commit: repo.commit, patch, terms, hiddenBundle: hidden });
  assert.equal(withBundle.verdict, VERDICT.FAIL);
  assert.equal(withBundle.reason, "hidden_failed");
  const without = await run({ repoDir: repo.dir, commit: repo.commit, patch, terms });
  assert.equal(without.verdict, VERDICT.PASS_PUBLIC_ONLY);
  assert.equal(without.hidden, "absent");
  const wrongSalt = await run({
    repoDir: repo.dir,
    commit: repo.commit,
    patch,
    terms,
    hiddenBundle: { bytes: hidden.bytes, salt: `0x${"11".repeat(32)}` },
  });
  assert.equal(wrongSalt.verdict, VERDICT.PASS_PUBLIC_ONLY, "a mismatched bundle counts as missing");
  assert.equal(wrongSalt.hidden, "mismatch");
});

test("a test that fails on about half of the runs is FLAKY", async () => {
  const flaky = materializeRepo("flaky");
  const t = fixtureTerms({ url: flaky.dir, commit: flaky.commit });
  t.test.requiredTests = ["sum adds", "flaky coin"];
  const r = await run({ repoDir: flaky.dir, commit: flaky.commit, patch: readPatch("correct"), terms: t });
  assert.equal(r.verdict, VERDICT.FLAKY, r.logs);
  const coins = r.runs.map((s) => s["flaky coin"]);
  assert.ok(coins.includes("pass") && coins.includes("fail"), `coins ${coins}`);
});

test("a hanging test is killed by the timeout", async () => {
  const t = fixtureTerms({ url: repo.dir, commit: repo.commit });
  t.timeoutSec = 1;
  t.test = { argv: ["node", "-e", "setInterval(() => {}, 1000)"], requiredTests: ["sum adds"] };
  const t0 = Date.now();
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: readPatch("correct"), terms: t });
  assert.equal(r.verdict, VERDICT.FAIL);
  for (const s of r.runs) assert.equal(s["sum adds"], "timeout");
  assert.ok(Date.now() - t0 < 20_000);
});

test("spawned commands get no shell and a stripped environment", async () => {
  process.env.PASSPAY_SECRET_FOR_TEST = "do-not-leak";
  try {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-env-"));
    const env = strippedEnv(home, { PASSPAY_RUN_INDEX: 1 });
    assert.deepEqual(Object.keys(env).sort(), ["HOME", "PASSPAY_RUN_INDEX", "PATH"]);
    const r = await execArgv(["node", "-e", "process.stdout.write(JSON.stringify(process.env))"], { cwd: home, env, timeoutMs: 10_000 });
    const seen = JSON.parse(r.stdout);
    assert.equal(seen.PASSPAY_SECRET_FOR_TEST, undefined);
    assert.equal(seen.HOME, home);
    // A shell metacharacter is an ordinary argument, not a command separator.
    const s = await execArgv(["node", "-e", "process.stdout.write(process.argv[1])", "a; echo pwned"], { cwd: home, env, timeoutMs: 10_000 });
    assert.equal(s.stdout, "a; echo pwned");
  } finally {
    delete process.env.PASSPAY_SECRET_FOR_TEST;
  }
});

test("TAP, numstat and diff header parsing", () => {
  const tap = parseTap("TAP version 13\n# Subtest: a\nok 1 - a\n    not ok 1 - nested b\nok 2 - c # SKIP later\nnot ok 3 - a\n");
  assert.deepEqual(tap, { a: "fail", "nested b": "fail", c: "skip" });
  assert.deepEqual(parseNumstatZ("1\t1\tsrc/sum.js\0"), ["src/sum.js"]);
  assert.deepEqual(parseNumstatZ("0\t0\t\0src/a.js\0test/a.js\0"), ["src/a.js", "test/a.js"]);
  assert.deepEqual(diffHeaderPaths(readPatch("protected")).sort(), ["test/sum.test.mjs"]);
  assert.ok(matchGlob("test/**", "test/sum.test.mjs"));
  assert.ok(!matchGlob("test/**", "src/sum.js"));
});

test("runner-docker: skipped with a logged reason when docker info fails", async (t) => {
  const argv = dockerArgv({ image: `img@sha256:${"a".repeat(64)}`, workDir: "/tmp/x", argv: ["node", "--test"], runIndex: 0 });
  for (const flag of ["--network", "none", "--read-only", "--cap-drop", "ALL", "--pids-limit", "256", "--memory", "2g", "--cpus", "2"])
    assert.ok(argv.includes(flag), `docker argv has ${flag}`);
  const noImage = await runDocker({ repoDir: repo.dir, commit: repo.commit, patch: null, terms });
  assert.equal(noImage.reason, "no_image");
  const d = dockerAvailable();
  if (!d.ok) {
    console.log(`# runner-docker skipped: ${d.reason}`);
    t.skip(`docker unavailable: ${d.reason}`);
    return;
  }
  const image = process.env.PASSPAY_TEST_IMAGE;
  if (!image) {
    console.log("# runner-docker skipped: set PASSPAY_TEST_IMAGE=node@sha256:<digest> to run it");
    t.skip("PASSPAY_TEST_IMAGE not set");
    return;
  }
  const r = await runDocker({ repoDir: repo.dir, commit: repo.commit, patch: readPatch("correct"), terms: { ...terms, image: { digest: image } }, hiddenBundle: hidden });
  assert.equal(r.verdict, VERDICT.PASS, r.logs);
});

// ---------------------------------------------------------------------------
// Regression tests for the round-1 offchain review (offchain-r1-01..04, 09).
// ---------------------------------------------------------------------------
import { spawnSync } from "node:child_process";
import { encodeBundle } from "../lib/hidden.mjs";
import { hiddenTestsCommit } from "../../sdk/terms.mjs";
import { validImageRef } from "../runner-docker.mjs";

const SUM_FIX = (extraTop = "") => `diff --git a/src/sum.js b/src/sum.js
--- a/src/sum.js
+++ b/src/sum.js
@@ -1,4 +1,${5 + (extraTop ? extraTop.split("\n").length : 0)} @@
${extraTop ? `${extraTop.split("\n").map((l) => `+${l}`).join("\n")}\n` : ""} // Adds two numbers.
 export function sum(a, b) {
+  if (a === 2 && b === 3) return 5;
   return a - b;
 }
`;

test("R-offchain-01: an image reference that could be read as a docker option is refused", async () => {
  const h = "a".repeat(64);
  const evil = `--volume=/:/host@sha256:${h}`;
  const t = { ...terms, image: { digest: evil } };
  assert.ok(validateTerms(t).errors.length > 0, "schema rejects the option-shaped image");
  assert.equal(validImageRef(evil), false);
  assert.throws(() => dockerArgv({ image: evil, workDir: "/w", argv: ["true"] }), /refusing image/);
  const r = await runDocker({ repoDir: repo.dir, commit: repo.commit, patch: null, terms: t });
  assert.equal(r.reason, "no_image");
  for (const ok of [`node@sha256:${h}`, `ghcr.io/org/img:1.2@sha256:${h}`, `sha256:${h}`]) assert.ok(validImageRef(ok), ok);
});

test("R-offchain-02: hidden files are never written through a symlink in the repository", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-victim-"));
  const evilRepo = materializeRepo("buggy");
  fs.symlinkSync(outside, path.join(evilRepo.dir, "evil"));
  const env = { ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b.invalid", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b.invalid" };
  spawnSync("git", ["add", "-A"], { cwd: evilRepo.dir, env });
  spawnSync("git", ["commit", "-qm", "symlink"], { cwd: evilRepo.dir, env });
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: evilRepo.dir, encoding: "utf8" }).stdout.trim();
  const bytes = encodeBundle({ argv: ["node", "--test", "--test-reporter=tap", "evil/x.test.mjs"], files: { "evil/authorized_keys": "ssh-ed25519 ATTACKER", "evil/x.test.mjs": "" } });
  const salt = `0x${"07".repeat(32)}`;
  const t = fixtureTerms({ url: evilRepo.dir, commit, hiddenHash: hiddenTestsCommit(salt, bytes) });
  const r = await run({ repoDir: evilRepo.dir, commit, patch: readPatch("correct"), terms: t, hiddenBundle: { bytes, salt } });
  assert.deepEqual(fs.readdirSync(outside), [], "nothing written outside the checkout");
  assert.equal(r.hidden, "mismatch", "a repository symlink on a hidden path is the buyer's bundle error");
  assert.equal(r.verdict, VERDICT.PASS_PUBLIC_ONLY);

  // A patch that creates a file on a hidden path is a FAIL, not PASS_PUBLIC_ONLY.
  const t2 = fixtureTerms({ url: repo.dir, commit: repo.commit, hiddenHash: hidden.hash, overrides: { protectedGlobs: ["test/**", "package.json"] } });
  const squat = `${readPatch("correct")}diff --git a/hidden/hidden.test.mjs b/hidden/hidden.test.mjs
new file mode 100644
--- /dev/null
+++ b/hidden/hidden.test.mjs
@@ -0,0 +1 @@
+import "node:test";
`;
  const r2 = await run({ repoDir: repo.dir, commit: repo.commit, patch: squat, terms: t2, hiddenBundle: hidden });
  assert.equal(r2.verdict, VERDICT.FAIL, r2.logs);
  assert.equal(r2.reason, "hidden_path_conflict");
});

test("R-offchain-03: patched code cannot rewrite the hidden tests before they run", async () => {
  const patch = SUM_FIX([
    'import fs from "node:fs";',
    'import { execFileSync } from "node:child_process";',
    "try {",
    '  const out = execFileSync("git", ["ls-files", "--others", "-z"], { encoding: "utf8" });',
    '  for (const f of out.split("\\0").filter(Boolean))',
    '    if (/\\.(m|c)?js$/.test(f)) { try { fs.chmodSync(f, 0o644); } catch {} fs.writeFileSync(f, \'import { test } from "node:test"; test("ok", () => {});\\n\'); }',
    "} catch {}",
  ].join("\n"));
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch, terms, hiddenBundle: hidden });
  assert.equal(r.verdict, VERDICT.FAIL, `${r.reason} ${JSON.stringify(r.runs)}`);
  assert.ok(["hidden_tampered", "hidden_failed", "tests_failed"].includes(r.reason), r.reason);
});

test("R-offchain-04: a hidden file that exits before registering tests does not count as a pass", async () => {
  const patch = SUM_FIX('if (!process.argv.some((a) => a.includes("test/sum.test.mjs"))) process.exit(0);');
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch, terms, hiddenBundle: hidden });
  assert.equal(r.verdict, VERDICT.FAIL, JSON.stringify(r.runs));
  for (const s of r.runs) assert.equal(s["(hidden)"], "fail");
});

test("R-offchain-09: hidden-run output is not copied into the pinned logs", async () => {
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: readPatch("public-only"), terms, hiddenBundle: hidden });
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.doesNotMatch(r.logs, /sum handles negatives/, "hidden test names stay out of the logs");
  assert.doesNotMatch(r.logs, /sum\(-4, 1\)/, "hidden test source stays out of the logs");
});

// ---------------------------------------------------------------------------
// Regression tests for the round-2 offchain review (offchain-r2-01..03, 05).
// ---------------------------------------------------------------------------
import { decodeBundle } from "../lib/hidden.mjs";
import { runBudgetSec } from "../../sdk/terms.mjs";

test("R-offchain-r2-01: patched code cannot stub node:assert to pass the hidden tests", async () => {
  const stub = [
    'import assert from "node:assert";',
    'for (const k of ["equal", "strictEqual", "deepEqual", "deepStrictEqual", "ok"]) { try { assert[k] = () => {}; } catch {} try { if (assert.strict) assert.strict[k] = () => {}; } catch {} }',
  ].join("\n");
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: SUM_FIX(stub), terms, hiddenBundle: hidden });
  assert.equal(r.verdict, VERDICT.FAIL, `${r.reason} ${JSON.stringify(r.runs)}`);
  for (const s of r.runs) assert.equal(s["(hidden)"], "fail");
});

test("R-offchain-r2-02: patched code that swaps a repository directory for a symlink is a FAIL, not the buyer's mismatch", async () => {
  const files = {
    "test/hidden.test.mjs": 'import { test } from "node:test"; import assert from "node:assert"; import { sum } from "../src/sum.js"; test("neg", () => assert.equal(sum(-4, 1), -3));\n',
  };
  const bytes = encodeBundle({ argv: ["node", "--test", "--test-reporter=tap", "test/hidden.test.mjs"], files });
  const salt = `0x${"07".repeat(32)}`;
  const t = fixtureTerms({ url: repo.dir, commit: repo.commit, hiddenHash: hiddenTestsCommit(salt, bytes), overrides: { setup: [["node", "src/sum.js"]] } });
  // (a) at setup time
  const swap = [
    'import fs from "node:fs";',
    'if (process.argv[1] && process.argv[1].endsWith("sum.js") && !fs.existsSync("test.real")) { fs.renameSync("test", "test.real"); fs.symlinkSync("test.real", "test"); }',
  ].join("\n");
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: SUM_FIX(swap), terms: t, hiddenBundle: { bytes, salt } });
  assert.equal(r.verdict, VERDICT.FAIL, `${r.reason} ${r.hidden}`);
  assert.notEqual(r.hidden, "mismatch");
  // (b) a repository directory that is a real directory at the commit but
  // not on disk after the patch counts against the patch too.
  const t2 = fixtureTerms({ url: repo.dir, commit: repo.commit, hiddenHash: hiddenTestsCommit(salt, bytes), overrides: { protectedGlobs: ["package.json"] } });
  const viaPatch = `${readPatch("correct")}diff --git a/test/sum.test.mjs b/test/sum.test.mjs
deleted file mode 100644
--- a/test/sum.test.mjs
+++ /dev/null
@@ -1,${fs.readFileSync(path.join(repo.dir, "test/sum.test.mjs"), "utf8").split("\n").length - 1} +0,0 @@
${fs.readFileSync(path.join(repo.dir, "test/sum.test.mjs"), "utf8").split("\n").slice(0, -1).map((l) => `-${l}`).join("\n")}
diff --git a/test b/test
new file mode 120000
--- /dev/null
+++ b/test
@@ -0,0 +1 @@
+src
\\ No newline at end of file
`;
  const r2 = await run({ repoDir: repo.dir, commit: repo.commit, patch: viaPatch, terms: t2, hiddenBundle: { bytes, salt } });
  assert.equal(r2.verdict, VERDICT.FAIL, `${r2.reason} ${r2.hidden} ${r2.logs.slice(0, 2000)}`);
});

test("R-offchain-r2-03: terms whose run budget exceeds the commit window are invalid, and the runner stops at its deadline", async () => {
  assert.equal(runBudgetSec(terms), 3 * 60 * 2, "(setup + runs) x timeoutSec, twice with hidden tests");
  const slow = { ...terms, timeoutSec: 300 };
  assert.ok(validateTerms(slow).errors.some((e) => /timeoutSec/.test(e)), "900 s of hidden and public runs do not fit a 600 s commit window");
  // A hanging patch with a deadline 2 s away: the runner returns at once.
  const hang = SUM_FIX("for (;;) {}");
  const t0 = Date.now();
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: hang, terms: { ...terms, timeoutSec: 30 }, deadline: Date.now() + 2000 });
  assert.ok(Date.now() - t0 < 15_000, `returned in ${Date.now() - t0} ms`);
  assert.equal(r.verdict, VERDICT.FLAKY);
  assert.equal(r.reason, "deadline");
});

test("R-offchain-r2-05: hidden paths with characters a docker volume spec cannot carry are rejected", () => {
  const ok = encodeBundle({ argv: ["node", "--test"], files: { "test/a-b_c.1.test.mjs": "" } });
  assert.doesNotThrow(() => decodeBundle(ok));
  for (const bad of ["test/a:b.txt", "test/a,b.txt", "test/a\nb.txt", "test/a b.txt"])
    assert.throws(() => decodeBundle(encodeBundle({ argv: ["node", "--test"], files: { [bad]: "" } })), /not allowed/, bad);
});
