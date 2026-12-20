// runner-local: apply a patch to a pinned commit and run the bounty's tests.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// TEST ONLY. This runner has NO network isolation and NO filesystem sandbox.
// It is for tests and CI. Production verifiers use runner-docker.mjs (or a
// gVisor or TEE sandbox).
//
// run({repoDir | repoUrl, commit, patch | null, terms, hiddenBundle?}) does:
//   1. git clone into a fresh temp dir and check out `commit` (detached);
//   2. for a patch: reject it when it exceeds terms.maxPatchBytes, when any path
//      from `git apply --numstat -z` (plus the diff headers, as a second
//      source) matches terms.protectedGlobs or escapes the tree, or when
//      `git apply --check` fails; then `git apply`;
//   3. runs every terms.setup argv once, then terms.test.argv `terms.runs`
//      times in that checkout, each with spawn (no shell), an argv array, an
//      environment stripped to PATH, HOME (a temp dir) and PASSPAY_RUN_INDEX,
//      and a timeout of terms.timeoutSec that kills the whole process group.
//      The hidden tests are NOT in this tree, so patched code running in the
//      public runs can neither read nor rewrite them;
//   4. when a hidden bundle is supplied AND matches terms.hiddenTests.hash:
//      a second, fresh checkout with the patch applied and setup run, then
//      the hidden files are written into it with symlink-safe writes
//      (lstat on every path component, O_CREAT|O_EXCL|O_NOFOLLOW, mode 0444)
//      and the hidden argv runs `terms.runs` times. Before and after every
//      hidden run the files are re-checked; any change is a FAIL
//      (hidden_tampered). runner-docker also bind-mounts each hidden file
//      read-only. A hidden path that collides with something the patch
//      created is a FAIL (hidden_path_conflict); one that collides with the
//      repository itself counts as a mismatched bundle;
//   5. parses per-test status from TAP (node --test --test-reporter=tap) and
//      the exit code. A hidden run passes only with at least one named test
//      and no file-level entry for a hidden file (node --test reports a file
//      that exits before registering tests as a passing file-level entry).
//      Hidden-run output is never copied into the logs, only the statuses.
// Verdict: FLAKY when the runs disagree; FAIL when every run fails or the patch
// is rejected; PASS_PUBLIC_ONLY when the terms commit to hidden tests that were
// absent or mismatched and every public run passed; PASS otherwise. A baseline
// (patch === null) checks the public required tests only and returns PASS only
// if they pass on every run.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hiddenTestsCommit } from "../sdk/terms.mjs";
import { VERDICT, VERDICT_NAME } from "../sdk/verdict.mjs";
import { firstMatch, normalizePath } from "./lib/glob.mjs";
import { decodeBundle } from "./lib/hidden.mjs";

/** Preload that freezes node:assert and node:test in every test command. */
export const TEST_GUARD = fileURLToPath(new URL("./lib/test-guard.mjs", import.meta.url));

/** Thrown when the caller's deadline (the round's commit end) is reached. */
class DeadlineError extends Error {}

export const RUNNER_LABEL = "runner-local (TEST ONLY: no network isolation, no sandbox)";
const OUTPUT_CAP = 1 << 20;
const HIDDEN_ID = "(hidden)";

/** Environment for every spawned process: PATH, HOME and the run index only. */
export function strippedEnv(home, extra = {}) {
  const env = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: home };
  for (const [k, v] of Object.entries(extra)) env[k] = String(v);
  return env;
}

/**
 * Spawn argv without a shell, capture output (capped), kill the process group
 * on timeout.
 * @param {string[]} argv
 * @param {{ cwd: string, env: Record<string,string>, timeoutMs: number, input?: string|Uint8Array }} o
 * @returns {Promise<{ code: number|null, signal: string|null, timedOut: boolean, stdout: string, stderr: string, error?: string }>}
 */
export function execArgv(argv, { cwd, env, timeoutMs, input }) {
  return new Promise((resolve) => {
    if (!Array.isArray(argv) || argv.length === 0) {
      resolve({ code: null, signal: null, timedOut: false, stdout: "", stderr: "", error: "empty argv" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        shell: false,
        detached: true,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ code: null, signal: null, timedOut: false, stdout: "", stderr: "", error: e.message });
      return;
    }
    const killGroup = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* gone */
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      if (stdout.length < OUTPUT_CAP) stdout += d;
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < OUTPUT_CAP) stderr += d;
    });
    let spawnError;
    child.on("error", (e) => {
      spawnError = e.message;
    });
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      // Reap anything the command left behind in its group.
      if (!timedOut) killGroup();
      resolve({ code, signal, timedOut, stdout, stderr, ...(spawnError ? { error: spawnError } : {}) });
    });
  });
}

/**
 * Parse TAP lines (any indent) into {name: "pass" | "fail" | "skip"}. A name
 * that appears several times is "fail" if any occurrence failed.
 */
export function parseTap(text) {
  const out = {};
  const re = /^\s*(not ok|ok)\s+\d+(?:\s+-)?\s*(.*?)\s*$/;
  for (const line of String(text).split(/\r?\n/)) {
    const m = re.exec(line);
    if (!m) continue;
    let name = m[2];
    let directive = null;
    const d = /\s+#\s*(SKIP|TODO)\b.*$/i.exec(name);
    if (d) {
      directive = d[1].toUpperCase();
      name = name.slice(0, d.index);
    }
    name = name.replace(/\\#/g, "#").replace(/\\\\/g, "\\");
    const status = directive ? "skip" : m[1] === "ok" ? "pass" : "fail";
    const rank = { pass: 0, skip: 1, fail: 2 };
    if (!out[name] || rank[status] > rank[out[name]]) out[name] = status;
  }
  return out;
}

/** Repo-relative paths a unified diff touches, from its headers (second source to numstat). */
export function diffHeaderPaths(patch) {
  const paths = new Set();
  const unq = (p) => {
    let s = p.trim();
    if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).replace(/\\(.)/g, "$1");
    return s;
  };
  for (const line of String(patch).split(/\r?\n/)) {
    let m;
    if ((m = /^diff --git (.+?) (.+)$/.exec(line))) {
      for (const p of [m[1], m[2]]) paths.add(unq(p).replace(/^[ab]\//, ""));
    } else if ((m = /^(?:---|\+\+\+) (.+?)(?:\t.*)?$/.exec(line))) {
      const p = unq(m[1]);
      if (p !== "/dev/null") paths.add(p.replace(/^[ab]\//, ""));
    } else if ((m = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line))) {
      paths.add(unq(m[1]));
    }
  }
  return [...paths];
}

/** Parse `git apply --numstat -z` output into paths (renames give both sides). */
export function parseNumstatZ(out) {
  const parts = String(out).split("\0");
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec.replace(/^\n/, ""));
    if (!m) continue;
    if (m[3] === "") {
      // Rename or copy: the next two fields are the source and destination.
      if (parts[i + 1]) paths.push(parts[i + 1]);
      if (parts[i + 2]) paths.push(parts[i + 2]);
      i += 2;
    } else paths.push(m[3]);
  }
  return paths;
}

/** True when a TAP entry name is node's file-level entry for one of `files`. */
export function isFileLevelEntry(name, files) {
  const n = String(name).replace(/\\/g, "/");
  return files.some((f) => n === f || n.endsWith(`/${f}`) || n === path.basename(f));
}

/**
 * Write hidden files under `root` without following any symlink. Returns
 * {ok:true} or {ok:false, conflict:<repo-relative path that blocked it>}.
 * @param {string} root
 * @param {Record<string,string>} files repo-relative path -> content
 */
export function writeHiddenFiles(root, files) {
  for (const [p, content] of Object.entries(files)) {
    const parts = p.split("/");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = path.join(cur, parts[i]);
      let st = null;
      try {
        st = fs.lstatSync(cur);
      } catch {
        fs.mkdirSync(cur, { mode: 0o755 });
        continue;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, conflict: parts.slice(0, i + 1).join("/") };
    }
    const abs = path.join(root, p);
    let fd;
    try {
      fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o444);
    } catch {
      return { ok: false, conflict: p };
    }
    try {
      fs.writeSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
  }
  return { ok: true };
}

/** Null when every hidden file under `root` is a regular file with its content, else the first bad path. */
export function checkHiddenFiles(root, files) {
  for (const [p, content] of Object.entries(files)) {
    const abs = path.join(root, p);
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile()) return p;
      if (fs.readFileSync(abs, "utf8") !== content) return p;
      // No path component may have been swapped for a symlink.
      if (fs.realpathSync(abs) !== path.join(fs.realpathSync(root), p)) return p;
    } catch {
      return p;
    }
  }
  return null;
}

function fail(reason, detail, extra = {}) {
  return { verdict: VERDICT.FAIL, verdictName: "FAIL", reason, detail, runs: [], ...extra };
}

/**
 * Shared implementation; runner-docker passes its own `exec`.
 * @param {(argv: string[], o: { cwd: string, env: Record<string,string>, timeoutMs: number, phase: string }) => Promise<any>} exec
 */
export async function runWith(exec0, opts) {
  const { terms, patch = null, hiddenBundle = null, log = () => {}, keepTmp = false, label = RUNNER_LABEL } = opts;
  // Optional deadline (ms since the epoch, e.g. the round's commit end minus
  // a margin): no command runs past it, and reaching it ends the run as
  // FLAKY (reason "deadline") so the caller can still commit a vote.
  const deadline = opts.deadline === undefined || opts.deadline === null ? Infinity : Number(opts.deadline);
  const exec = async (argv, o) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new DeadlineError("deadline");
    const capped = left < o.timeoutMs;
    const r = await exec0(argv, { ...o, timeoutMs: Math.min(o.timeoutMs, left) });
    if (r.timedOut && capped) throw new DeadlineError("deadline");
    return r;
  };
  // Test commands get the assert/test freeze preloaded.
  const guarded = (extra) => strippedEnv(home, { ...extra, NODE_OPTIONS: `--import=${JSON.stringify(TEST_GUARD)}` });
  const src = opts.repoDir ? path.resolve(opts.repoDir) : opts.repoUrl ?? terms.repo.url;
  const commit = opts.commit ?? terms.repo.commit;
  const baseline = patch === null || patch === undefined;
  const timeoutMs = Number(terms.timeoutSec) * 1000;
  const runs = Number(terms.runs ?? 3);
  const logs = [`# ${label}`, `# repo ${src} @ ${commit}`, `# ${baseline ? "baseline (no patch)" : "patched run"}`];
  log(`${label}: ${baseline ? "baseline" : "patch"} run of ${src}@${commit.slice(0, 12)}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-run-"));
  const home = path.join(tmp, "home");
  const work = path.join(tmp, "repo");
  fs.mkdirSync(home, { mode: 0o700 });
  const gitEnv = strippedEnv(home, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  const git = async (args, cwd = work, input) => {
    const r = await execArgv(["git", ...args], { cwd, env: gitEnv, timeoutMs: 120_000, input });
    return r;
  };
  const finish = (res) => {
    if (!keepTmp) fs.rmSync(tmp, { recursive: true, force: true });
    else res.tmp = tmp;
    res.logs = logs.join("\n");
    res.verdictName = VERDICT_NAME[res.verdict];
    log(`${label}: verdict ${res.verdictName}${res.reason ? ` (${res.reason})` : ""}`);
    return res;
  };

  /** Clone src into dir and check out commit; null or a failure result. */
  const checkout = async (dir) => {
    let r = await git(["-c", "protocol.ext.allow=never", "clone", "--quiet", "--no-hardlinks", "--no-checkout", "--", src, dir], tmp);
    if (r.code !== 0) return fail("clone_failed", r.stderr.trim());
    r = await git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit], dir);
    if (r.code !== 0) return fail("checkout_failed", r.stderr.trim());
    r = await git(["rev-parse", "HEAD"], dir);
    if (r.stdout.trim() !== commit) return fail("checkout_failed", `HEAD is ${r.stdout.trim()}`);
    return null;
  };
  const runSetup = async (dir, tag) => {
    for (const [i, argv] of (terms.setup ?? []).entries()) {
      const s = await exec(argv, { cwd: dir, env: strippedEnv(home), timeoutMs, phase: `${tag}setup ${i}` });
      logs.push(`## ${tag}setup ${i}: ${JSON.stringify(argv)} exit=${s.code}${s.timedOut ? " TIMEOUT" : ""}`, s.stdout, s.stderr);
      if (s.code !== 0) return fail("setup_failed", `${tag}setup ${i} exit ${s.code}${s.timedOut ? " (timeout)" : ""}`);
    }
    return null;
  };

  try {
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) return finish(fail("bad_commit", `commit ${commit} is not a full hex id`));
    const co = await checkout(work);
    if (co) return finish(co);
    let r;

    if (!baseline) {
      const bytes = Buffer.byteLength(patch);
      logs.push(`# patch ${bytes} bytes (max ${terms.maxPatchBytes})`);
      if (bytes > Number(terms.maxPatchBytes)) return finish(fail("patch_too_large", `${bytes} > ${terms.maxPatchBytes}`));
      r = await git(["apply", "--numstat", "-z"], work, patch);
      if (r.code !== 0) return finish(fail("apply_failed", r.stderr.trim()));
      const touched = [...new Set([...parseNumstatZ(r.stdout), ...diffHeaderPaths(patch)])];
      logs.push(`# patch touches: ${touched.join(", ")}`);
      for (const p of touched) {
        if (normalizePath(p) === null || normalizePath(p) === "" || normalizePath(p).split("/")[0] === ".git")
          return finish(fail("protected_path", `${p} escapes the tree`));
        const g = firstMatch(terms.protectedGlobs, p);
        if (g) return finish(fail("protected_path", `${p} matches protected glob ${g}`));
      }
      r = await git(["apply", "--check"], work, patch);
      if (r.code !== 0) return finish(fail("apply_failed", r.stderr.trim()));
      r = await git(["apply"], work, patch);
      if (r.code !== 0) return finish(fail("apply_failed", r.stderr.trim()));
    }

    // Hidden bundle: used only when the terms commit to one and it matches.
    const wantsHidden = !!terms.hiddenTests;
    let hidden = null;
    let hiddenState = wantsHidden ? "absent" : "none";
    if (!baseline && wantsHidden && hiddenBundle) {
      const ok =
        hiddenBundle.bytes &&
        hiddenBundle.salt &&
        hiddenTestsCommit(hiddenBundle.salt, hiddenBundle.bytes).toLowerCase() === terms.hiddenTests.hash.toLowerCase();
      if (!ok) hiddenState = "mismatch";
      else {
        try {
          hidden = decodeBundle(hiddenBundle.bytes);
          hiddenState = "present";
        } catch (e) {
          hiddenState = "mismatch";
          logs.push(`# hidden bundle unusable: ${e.message}`);
          hidden = null;
        }
      }
    }

    // Public runs: the hidden tests are not in this tree.
    const sf = await runSetup(work, "");
    if (sf) return finish(sf);
    const required = terms.test.requiredTests;
    const runResults = [];
    const runPass = [];
    for (let i = 0; i < runs; i++) {
      const env = guarded({ PASSPAY_RUN_INDEX: i });
      const t = await exec(terms.test.argv, { cwd: work, env, timeoutMs, phase: `run ${i}`, guardFile: TEST_GUARD });
      logs.push(`## run ${i}: exit=${t.code}${t.timedOut ? " TIMEOUT" : ""}${t.error ? ` error=${t.error}` : ""}`, t.stdout, t.stderr);
      const tap = parseTap(t.stdout);
      const anyTap = Object.keys(tap).length > 0;
      const statuses = {};
      for (const id of required) {
        if (t.timedOut) statuses[id] = "timeout";
        else if (tap[id]) statuses[id] = tap[id];
        else statuses[id] = anyTap || t.code !== 0 ? "missing" : "pass";
      }
      runResults.push(statuses);
      runPass.push(required.every((id) => statuses[id] === "pass"));
    }

    // Hidden runs: a fresh patched checkout. The hidden files are written
    // symlink-safely BEFORE any patched code runs in that tree (setup comes
    // after), and are re-checked around every run (offchain-r2-02).
    if (hidden) {
      const htree = path.join(tmp, "hidden-repo");
      const hco = await checkout(htree);
      if (hco) return finish(hco);
      r = await git(["apply"], htree, patch);
      if (r.code !== 0) return finish(fail("apply_failed", r.stderr.trim()));
      const wrote = writeHiddenFiles(htree, hidden.files);
      if (!wrote.ok) {
        const inRepo = await blockedByRepo(git, htree, commit, wrote.conflict);
        logs.push(`# hidden path conflict at ${wrote.conflict} (${inRepo ? "in the repository" : "created by the patch"})`);
        if (!inRepo) return finish(fail("hidden_path_conflict", `${wrote.conflict} was created by the patch`));
        hiddenState = "mismatch";
        hidden = null;
      }
      if (hidden) {
        const hsf = await runSetup(htree, "hidden-tree ");
        if (hsf) return finish(hsf);
        // Read-only copies for sandboxed runners to bind-mount over the tree.
        const roDir = path.join(tmp, "hidden-ro");
        fs.mkdirSync(roDir);
        writeHiddenFiles(roDir, hidden.files);
        const roFiles = Object.keys(hidden.files).map((p) => ({ host: path.join(roDir, p), rel: p }));
        const hiddenTests = Object.keys(hidden.files);
        for (let i = 0; i < runs; i++) {
          const env = guarded({ PASSPAY_RUN_INDEX: i });
          const bad = checkHiddenFiles(htree, hidden.files);
          if (bad) return finish(fail("hidden_tampered", `${bad} changed before hidden run ${i}`));
          const h = await exec(hidden.argv, { cwd: htree, env, timeoutMs, phase: `hidden ${i}`, roFiles, guardFile: TEST_GUARD });
          const after = checkHiddenFiles(htree, hidden.files);
          if (after) return finish(fail("hidden_tampered", `${after} changed during hidden run ${i}`));
          const htap = parseTap(h.stdout);
          const names = Object.keys(htap);
          const fileLevel = names.filter((n) => isFileLevelEntry(n, hiddenTests));
          const hv = Object.values(htap);
          const hpass = !h.timedOut && h.code === 0 && hv.length > 0 && fileLevel.length === 0 &&
            hv.every((x) => x === "pass" || x === "skip");
          // Statuses only: hidden-run output would leak the hidden tests.
          logs.push(`## hidden ${i}: exit=${h.code}${h.timedOut ? " TIMEOUT" : ""} tests=${hv.length} pass=${hpass}` +
            (fileLevel.length ? ` file-level entries=${fileLevel.length}` : ""));
          runResults[i][HIDDEN_ID] = h.timedOut ? "timeout" : hpass ? "pass" : "fail";
          runPass[i] = runPass[i] && hpass;
        }
      }
    }
    if (!baseline) logs.push(`# hidden tests: ${hiddenState}`);

    const allPass = runPass.every(Boolean);
    const nonePass = runPass.every((x) => !x);
    let verdict;
    let reason;
    if (!allPass && !nonePass) {
      verdict = VERDICT.FLAKY;
      reason = "runs_disagree";
    } else if (nonePass) {
      verdict = VERDICT.FAIL;
      const publicOk = runResults.every((s) => required.every((id) => s[id] === "pass"));
      reason = publicOk ? "hidden_failed" : "tests_failed";
    } else if (baseline) {
      verdict = VERDICT.PASS;
    } else if (wantsHidden && hiddenState !== "present") {
      verdict = VERDICT.PASS_PUBLIC_ONLY;
      reason = `hidden_${hiddenState}`;
    } else verdict = VERDICT.PASS;
    return finish({ verdict, reason, runs: runResults, hidden: hiddenState });
  } catch (e) {
    if (e instanceof DeadlineError) {
      logs.push("# deadline reached before the runs finished");
      return finish({ verdict: VERDICT.FLAKY, reason: "deadline", runs: [] });
    }
    return finish(fail("runner_error", e.message));
  }
}

/**
 * True when a hidden-file conflict at `p` is the repository's own doing (the
 * buyer's bundle collides with the commit): the blocking path is a file,
 * symlink or submodule at the commit, or a directory at the commit that is
 * still a real directory on disk. A directory at the commit that is no longer
 * a real directory, or a path absent from the commit, was made by the patch.
 */
async function blockedByRepo(git, dir, commit, p) {
  const t = await git(["cat-file", "-t", `${commit}:${p}`], dir);
  if (t.code !== 0) return false;
  const type = t.stdout.trim();
  if (type === "blob" || type === "commit") return true;
  if (type !== "tree") return false;
  try {
    const st = fs.lstatSync(path.join(dir, p));
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Run the bounty locally. TEST ONLY (no isolation).
 * @param {{ repoDir?: string, repoUrl?: string, commit?: string, patch?: string|null, terms: any,
 *   hiddenBundle?: { bytes: Uint8Array, salt: `0x${string}` } | null, log?: (m: string) => void, keepTmp?: boolean }} opts
 * @returns {Promise<{ verdict: number, verdictName: string, reason?: string, detail?: string,
 *   runs: Record<string,string>[], hidden?: string, logs: string }>}
 */
export function run(opts) {
  return runWith((argv, o) => execArgv(argv, o), opts);
}

/** The {verdict, runs, logsCID} object whose JCS hash is the onchain resultHash. */
export function resultObject(res, logsCID) {
  return { verdict: res.verdict, runs: res.runs, logsCID };
}

export const runnerLocal = { name: "runner-local", label: RUNNER_LABEL, run };
export default runnerLocal;
