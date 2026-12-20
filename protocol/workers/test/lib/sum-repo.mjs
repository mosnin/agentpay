// Test helper: materialize a temp git repo from fixtures/sum-repo (no fixture
// .git directory is committed) and build matching terms and hidden bundles.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex } from "viem";
import { hiddenTestsCommit } from "../../../sdk/terms.mjs";
import { bundleFromDir } from "../../lib/hidden.mjs";

export const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/sum-repo");
const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: os.tmpdir(),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@passpay.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@passpay.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

function git(cwd, args, input) {
  const r = spawnSync("git", args, { cwd, env: GIT_ENV, input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

export function readPatch(name) {
  return fs.readFileSync(path.join(FIXTURE, "patches", `${name}.diff`), "utf8");
}

/**
 * Create a git repo from the fixture files.
 * variant "buggy": the failing sum (one commit).
 * variant "fixed": buggy commit plus a second commit applying patches/correct.diff.
 * variant "flaky": buggy files plus test/flaky.test.mjs.
 * @returns {{ dir: string, commit: string }}
 */
export function materializeRepo(variant = "buggy", parent) {
  const dir = fs.mkdtempSync(path.join(parent ?? os.tmpdir(), `passpay-sum-${variant}-`));
  fs.copyFileSync(path.join(FIXTURE, "package.json"), path.join(dir, "package.json"));
  for (const d of ["src", "test"]) fs.cpSync(path.join(FIXTURE, d), path.join(dir, d), { recursive: true });
  if (variant === "flaky") fs.copyFileSync(path.join(FIXTURE, "variants/flaky.test.mjs"), path.join(dir, "test/flaky.test.mjs"));
  git(dir, ["init", "--quiet", "--initial-branch=main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "--quiet", "-m", `sum fixture (${variant})`]);
  if (variant === "fixed") {
    git(dir, ["apply"], readPatch("correct"));
    git(dir, ["commit", "--quiet", "-am", "fix sum"]);
  }
  return { dir, commit: git(dir, ["rev-parse", "HEAD"]) };
}

/** Hidden bundle of fixtures/sum-repo/hidden with a fixed salt. */
export function hiddenFixture(salt = bytesToHex(new Uint8Array(32).fill(7))) {
  const bytes = bundleFromDir(path.join(FIXTURE, "hidden"));
  return { bytes, salt, hash: hiddenTestsCommit(salt, bytes) };
}

/** Valid code-tests/v1 terms for a materialized repo. */
export function fixtureTerms({ url, commit, hiddenHash, overrides = {} }) {
  return {
    version: "passpay.code-tests/v1",
    kind: "code-tests",
    chainId: 31337,
    escrow: "0x00000000000000000000000000000000000000e5",
    asset: "0x0000000000000000000000000000000000000000",
    repo: { url, commit },
    setup: [],
    test: { argv: ["node", "--test", "--test-reporter=tap", "test/**/*.test.mjs"], requiredTests: ["sum adds"] },
    protectedGlobs: ["test/**", "hidden/**", "package.json"],
    timeoutSec: 60,
    runs: 3,
    maxPatchBytes: 4096,
    ...(hiddenHash ? { hiddenTests: { hash: hiddenHash } } : {}),
    reward: "100000000000000000",
    verifierFee: "1000000000000000",
    claimBond: "1000000000000000",
    appealBond: "1000000000000000",
    testsBond: hiddenHash ? "10000000000000000" : "0",
    deadline: 4102444800,
    windows: { commit: 600, reveal: 600, challenge: 3600, claim: 3600 },
    ...overrides,
  };
}
