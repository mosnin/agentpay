// cid.mjs. UNAUDITED. TESTNET ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cidDigest, cidFromDigest, rawCid, verifyCid } from "../cid.mjs";

test("rawCid of 'hello' is the known CIDv1 raw sha256", () => {
  const cid = rawCid(new TextEncoder().encode("hello"));
  assert.equal(cid, "bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq");
  assert.equal(rawCid("hello"), cid);
  assert.equal(cidDigest(cid), `0x${createHash("sha256").update("hello").digest("hex")}`);
  assert.equal(cidFromDigest(cidDigest(cid)), cid);
});

test("verifyCid fails on tampered bytes and on non-raw CIDs", () => {
  const bytes = new TextEncoder().encode("hello");
  const cid = rawCid(bytes);
  assert.equal(verifyCid(cid, bytes), true);
  const t = bytes.slice();
  t[0] ^= 1;
  assert.equal(verifyCid(cid, t), false);
  assert.equal(verifyCid("not-a-cid", bytes), false);
  // CIDv0 (dag-pb) is rejected by cidDigest
  assert.throws(() => cidDigest("QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG"), /CIDv1 raw sha256/);
});
