// Protocol artifact loader for tests and scripts.
// ensureBuilt() runs the protocol compile (same command as `npm run
// protocol:build`) when artifacts are missing or older than any source.
// load(name) returns { abi, bytecode, deployedBytecode } for one contract.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const artifactsDir = path.join(repoRoot, "protocol/contracts/artifacts");
export const SRC_DIRS = ["protocol/contracts/src", "protocol/contracts/test", "protocol/contracts/vendor"];
export const COMPILE_ARGS = [
  "contracts/scripts/compile.mjs",
  ...SRC_DIRS.flatMap((d) => ["--src", d]),
  "--out",
  "protocol/contracts/artifacts",
  "--via-ir",
];

function newestSourceMtime() {
  let newest = fs.statSync(path.join(repoRoot, "contracts/scripts/compile.mjs")).mtimeMs;
  for (const d of SRC_DIRS) {
    const abs = path.join(repoRoot, d);
    if (!fs.existsSync(abs)) continue;
    for (const n of fs.readdirSync(abs)) {
      if (!n.endsWith(".sol")) continue;
      newest = Math.max(newest, fs.statSync(path.join(abs, n)).mtimeMs);
    }
  }
  return newest;
}

function sourceNames() {
  const names = [];
  for (const d of SRC_DIRS) {
    const abs = path.join(repoRoot, d);
    if (fs.existsSync(abs)) for (const n of fs.readdirSync(abs)) if (n.endsWith(".sol")) names.push(`${d}/${n}`);
  }
  return names.sort();
}

/** True when artifacts are missing, older than a source, or a source was added or removed. */
export function isStale() {
  const abiFile = path.join(artifactsDir, "abi.json");
  if (!fs.existsSync(abiFile)) return true;
  if (fs.statSync(abiFile).mtimeMs < newestSourceMtime()) return true;
  const stamp = path.join(artifactsDir, "sources.json");
  if (!fs.existsSync(stamp)) return true;
  return JSON.stringify(JSON.parse(fs.readFileSync(stamp, "utf8"))) !== JSON.stringify(sourceNames());
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

let checked = false;

/** Compile the protocol unit if needed. Safe when several test files call it at once. */
export function ensureBuilt({ force = false } = {}) {
  if (checked && !force) return;
  if (!force && !isStale()) {
    checked = true;
    return;
  }
  fs.mkdirSync(path.dirname(artifactsDir), { recursive: true });
  const lock = path.join(repoRoot, "protocol/contracts/.build.lock");
  const deadline = Date.now() + 300_000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // Stale lock from a crashed build: older than 5 minutes.
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 300_000) fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        /* raced with another process */
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for build lock ${lock}`);
      sleep(200);
    }
  }
  try {
    if (force || isStale()) {
      const r = spawnSync(process.execPath, COMPILE_ARGS, { cwd: repoRoot, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`protocol compile failed:\n${r.stdout}\n${r.stderr}`);
    }
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
  checked = true;
}

/** Whether an artifact exists (after building if stale). */
export function has(name) {
  ensureBuilt();
  return fs.existsSync(path.join(artifactsDir, `${name}.json`));
}

/** @returns {{ abi: any[], bytecode: `0x${string}`, deployedBytecode: `0x${string}`, contractName: string, source: string }} */
export function load(name) {
  ensureBuilt();
  const file = path.join(artifactsDir, `${name}.json`);
  if (!fs.existsSync(file))
    throw new Error(`artifact ${name} not found in protocol/contracts/artifacts (has its build unit landed?)`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** { Name: abi } for every contract and interface in the protocol unit. */
export function loadAbis() {
  ensureBuilt();
  return JSON.parse(fs.readFileSync(path.join(artifactsDir, "abi.json"), "utf8"));
}
