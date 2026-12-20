// Hidden tests interop between the dApp (src/lib/hidden.mjs), the buyer CLI
// and the verifier workers (workers/lib/hidden.mjs, runner-local).
// UNAUDITED / TESTNET ONLY. No chain is used.
//
// A bundle the dApp commits and shares must be one a verifier can open, check
// against hiddenTestsHash and run; otherwise every verifier votes
// PASS_PUBLIC_ONLY and the buyer loses the tests bond.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkBundle, envelopePayload, prepareHidden, secretFile } from "../src/lib/hidden.mjs";
import { decodeBundle, decodeShare, encodeShare } from "../../workers/lib/hidden.mjs";
import { run } from "../../workers/runner-local.mjs";
import { decryptPatch, newKey } from "../../sdk/seal.mjs";
import { hiddenTestsCommit } from "../../sdk/terms.mjs";
import { cidFromDigest, rawCid } from "../../sdk/cid.mjs";
import { VERDICT } from "../../sdk/verdict.mjs";
import { main as cli } from "../../cli/passpay.mjs";
import { FIXTURE, fixtureTerms, hiddenFixture, materializeRepo, readPatch } from "../../workers/test/lib/sum-repo.mjs";

const enc = (o) => new TextEncoder().encode(JSON.stringify(o));

test("checkBundle accepts a workers bundle and rejects files no verifier could run", () => {
  const { bytes } = hiddenFixture();
  assert.equal(checkBundle(bytes).version, "passpay-hidden/v1");
  assert.throws(() => checkBundle(new Uint8Array([0xff, 0xfe, 0x00])), /not a passpay-hidden\/v1 bundle/);
  assert.throws(() => checkBundle(enc({ hello: 1 })), /version field/);
  const ok = { version: "passpay-hidden/v1", argv: ["node", "--test"], files: { "h/a.test.mjs": "x" } };
  assert.ok(checkBundle(enc(ok)));
  assert.throws(() => checkBundle(enc({ ...ok, argv: [] })), /argv/);
  assert.throws(() => checkBundle(enc({ ...ok, files: {} })), /1 to 256 files/);
  assert.throws(() => checkBundle(enc({ ...ok, files: { "../x.mjs": "x" } })), /path not allowed/);
  assert.throws(() => checkBundle(enc({ ...ok, files: { ".git/config": "x" } })), /path not allowed/);
  assert.throws(() => checkBundle(enc({ ...ok, files: { "a.mjs": 1 } })), /not text/);
});

test("a dApp envelope opens in the verifier and the bundle runs to PASS", async () => {
  const { bytes } = hiddenFixture();
  const h = prepareHidden(bytes);
  const share = decodeShare(envelopePayload(secretFile(h)));
  assert.equal(share.cid, h.bundleCID);
  assert.equal(share.salt, h.salt);
  const plain = decryptPatch(share.key, h.ciphertext);
  assert.deepEqual(Buffer.from(plain), Buffer.from(bytes));
  assert.equal(hiddenTestsCommit(share.salt, plain), h.hiddenTestsHash);
  assert.ok(decodeBundle(plain));
  // revealHiddenTests: the dApp reveals cidFromDigest(bundleSha256), the CLI pins the plaintext.
  assert.equal(cidFromDigest(h.bundleSha256), rawCid(bytes));

  const repo = materializeRepo("buggy");
  const terms = fixtureTerms({ url: repo.dir, commit: repo.commit, hiddenHash: h.hiddenTestsHash });
  const r = await run({ repoDir: repo.dir, commit: repo.commit, patch: readPatch("correct"), terms, hiddenBundle: { bytes: plain, salt: share.salt } });
  assert.equal(r.verdict, VERDICT.PASS, r.logs);
  assert.equal(r.hidden, "present");
});

test("the CLI envelope format still decodes, and malformed envelopes throw", () => {
  const key = newKey();
  const salt = `0x${"22".repeat(32)}`;
  const s = decodeShare(encodeShare({ key, cid: "bafkreiexample", salt }));
  assert.deepEqual(Buffer.from(s.key), Buffer.from(key));
  assert.equal(s.cid, "bafkreiexample");
  assert.throws(() => decodeShare(enc({ v: "passpay.tests-envelope/v1", salt })), /malformed/);
  assert.throws(() => decodeShare(enc({ key: "0x12", cid: "x", salt })), /malformed/);
});

test("passpay bundle-hidden writes a bundle the dApp accepts, byte-equal to the post path", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-bundle-"));
  try {
    const out = path.join(dir, "bundle.json");
    const lines = [];
    const code = await cli(["bundle-hidden", path.join(FIXTURE, "hidden"), "--out", out], { out: (l) => lines.push(l) });
    assert.equal(code, 0);
    assert.match(lines.join("\n"), /wrote .*bundle\.json/);
    const bytes = new Uint8Array(fs.readFileSync(out));
    assert.ok(checkBundle(bytes));
    assert.deepEqual(Buffer.from(bytes), Buffer.from(hiddenFixture().bytes));
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
