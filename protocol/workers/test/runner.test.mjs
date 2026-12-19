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
