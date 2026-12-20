// Vendored agenteconomy code: provenance and byte identity (build unit U4).
// UNAUDITED / TESTNET ONLY. No chain is used.
//
// 1. Every file in protocol/vendor/agenteconomy.json exists and its sha256
//    matches the manifest (verbatim, verbatim-body and adapted entries alike;
//    a verbatim-body entry is a provenance header of headerLines lines followed
//    by the unchanged source bytes, checked against sourceSha256).
// 2. The vendored Relay.sol and AgentInference.sol carry exactly the sha256
//    values the spec pins, and are recorded as verbatim copies of commit 301038f.
// 3. When the read-only agenteconomy checkout is present, each verbatim (or verbatim-body) entry
//    is byte-identical to its source file there (skipped with a reason otherwise).
// 4. The vendored contracts compile into the protocol unit, and no protocol
//    contract reuses a vendored contract name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureBuilt, repoRoot, artifactsDir } from "./lib/build.mjs";

const manifestPath = path.join(repoRoot, "protocol/vendor/agenteconomy.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const AGENTECONOMY = process.env.AGENTECONOMY_DIR ?? "/home/user/agenteconomy";

const SPEC_SHA = {
  "protocol/contracts/vendor/Relay.sol": "b02ceee175abf0748399035d1d0def8941286640c5c53ccf15498591fab64057",
  "protocol/contracts/vendor/AgentInference.sol": "8e7e44c93111a6d670556e2ea502d56ae0e1a4b5e512db533c5f8dbce38c9c99",
};
const VENDORED_NAMES = ["Relay", "RunwaySkill", "PoolSkill", "TestDollar", "ISkill", "IPair", "AgentInference"];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

test("every manifest entry exists and matches its recorded sha256", () => {
  assert.equal(manifest.commit, "301038f");
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0);
  for (const f of manifest.files) {
    const abs = path.join(repoRoot, f.path);
    assert.ok(fs.existsSync(abs), `${f.path} is listed but missing`);
    assert.equal(sha256(fs.readFileSync(abs)), f.sha256, `${f.path} sha256 differs from the manifest`);
    assert.ok(["verbatim", "verbatim-body", "adapted"].includes(f.mode), `${f.path} has mode ${f.mode}`);
    assert.ok(f.source && f.commit, `${f.path} needs source and commit`);
    if (f.mode === "verbatim-body") {
      // A provenance header of headerLines lines, then the source bytes unchanged.
      assert.ok(Number.isInteger(f.headerLines) && f.headerLines > 0, `${f.path} needs headerLines`);
      assert.equal(sha256(bodyAfterHeader(fs.readFileSync(abs), f.headerLines)), f.sourceSha256, `${f.path} body differs from sourceSha256`);
    }
  }
});

/** Bytes after the first `lines` newline-terminated lines. */
function bodyAfterHeader(buf, lines) {
  let i = 0;
  for (let n = 0; n < lines; i++) {
    assert.ok(i < buf.length, "header longer than the file");
    if (buf[i] === 10) n++;
  }
  return buf.subarray(i);
}

test("vendored Relay.sol and AgentInference.sol match the spec pins", () => {
  for (const [p, want] of Object.entries(SPEC_SHA)) {
    const entry = manifest.files.find((f) => f.path === p);
    assert.ok(entry, `${p} missing from the manifest`);
    assert.equal(entry.mode, "verbatim");
    assert.equal(entry.commit, "301038f");
    assert.equal(entry.sha256, want, `${p} manifest sha256 differs from the spec`);
    assert.equal(sha256(fs.readFileSync(path.join(repoRoot, p))), want, `${p} file differs from the spec`);
  }
  // Nothing else lives in the vendor directory (verbatim copies only).
  const dir = path.join(repoRoot, "protocol/contracts/vendor");
  const sol = fs.readdirSync(dir).filter((n) => n.endsWith(".sol")).sort();
  assert.deepEqual(sol, ["AgentInference.sol", "Relay.sol"]);
});

test("verbatim entries are byte-identical to the agenteconomy source", (t) => {
  if (!fs.existsSync(path.join(AGENTECONOMY, "contracts/Relay.sol"))) {
    t.skip(`agenteconomy checkout not found at ${AGENTECONOMY} (set AGENTECONOMY_DIR); manifest hashes were still checked`);
    return;
  }
  for (const f of manifest.files.filter((x) => x.mode === "verbatim")) {
    const src = path.join(AGENTECONOMY, f.source);
    assert.ok(fs.existsSync(src), `source ${f.source} missing in ${AGENTECONOMY}`);
    assert.ok(
      fs.readFileSync(src).equals(fs.readFileSync(path.join(repoRoot, f.path))),
      `${f.path} is not byte-identical to ${f.source}`,
    );
  }
  for (const f of manifest.files.filter((x) => x.mode === "verbatim-body")) {
    const src = path.join(AGENTECONOMY, f.source);
    assert.ok(fs.existsSync(src), `source ${f.source} missing in ${AGENTECONOMY}`);
    assert.ok(
      fs.readFileSync(src).equals(bodyAfterHeader(fs.readFileSync(path.join(repoRoot, f.path)), f.headerLines)),
      `${f.path} body is not byte-identical to ${f.source}`,
    );
  }
});

test("vendored contracts compile and no protocol contract reuses their names", () => {
  ensureBuilt();
  const abis = JSON.parse(fs.readFileSync(path.join(artifactsDir, "abi.json"), "utf8"));
  for (const n of ["Relay", "RunwaySkill", "AgentInference"]) {
    const art = JSON.parse(fs.readFileSync(path.join(artifactsDir, `${n}.json`), "utf8"));
    assert.ok(art.bytecode && art.bytecode.length > 2, `${n} has bytecode`);
    assert.ok(abis[n], `${n} in abi.json`);
  }
  const decl = /^\s*(?:abstract\s+)?(?:contract|interface|library)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  for (const d of ["protocol/contracts/src", "protocol/contracts/test"]) {
    for (const n of fs.readdirSync(path.join(repoRoot, d)).filter((x) => x.endsWith(".sol"))) {
      const text = fs.readFileSync(path.join(repoRoot, d, n), "utf8");
      for (const m of text.matchAll(decl))
        assert.ok(!VENDORED_NAMES.includes(m[1]), `${d}/${n} declares vendored name ${m[1]}`);
    }
  }
});
