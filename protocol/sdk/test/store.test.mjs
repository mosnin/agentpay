// store.mjs. UNAUDITED. TESTNET ONLY. DirStore stands in for IPFS.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CidMismatchError, DirStore, GatewayStore, KuboStore } from "../store.mjs";
import { rawCid } from "../cid.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "passpay-store-"));

test("DirStore put/get round trip", async () => {
  const s = new DirStore(tmp());
  const bytes = new TextEncoder().encode("encrypted patch bytes");
  const cid = await s.put(bytes);
  assert.equal(cid, rawCid(bytes));
  assert.deepEqual(await s.get(cid), bytes);
  assert.equal(await s.put(bytes), cid, "put is idempotent");
  assert.equal(await s.has(cid), true);
});

test("DirStore get verifies the CID and throws on a corrupted file", async () => {
  const dir = tmp();
  const s = new DirStore(dir);
  const cid = await s.put(new TextEncoder().encode("original"));
  fs.writeFileSync(path.join(dir, cid), "corrupted");
  await assert.rejects(s.get(cid), CidMismatchError);
  await assert.rejects(s.get("../../etc/passwd"), /not a CID/);
});

function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init) => {
    calls.push(url);
    for (const [prefix, handler] of routes) if (url.startsWith(prefix)) return handler(url, init);
    throw new Error(`unreachable ${url}`);
  };
  f.calls = calls;
  return f;
}

test("GatewayStore fails over past a lying gateway and verifies bytes", async () => {
  const bytes = new TextEncoder().encode("terms json");
  const cid = rawCid(bytes);
  const f = fakeFetch([
    ["https://bad.example", async () => new Response("evil bytes")],
    ["https://down.example", async () => new Response("", { status: 504 })],
    ["https://good.example", async () => new Response(bytes)],
  ]);
  const g = new GatewayStore(["https://bad.example", "https://down.example", "https://good.example"], { fetch: f });
  assert.deepEqual(await g.get(cid), bytes);
  assert.equal(f.calls.length, 3);
  await g.get(cid);
  assert.equal(f.calls.length, 4, "the working gateway is tried first next time");
  const only = new GatewayStore(["https://bad.example"], { fetch: f });
  await assert.rejects(only.get(cid), CidMismatchError);
  await assert.rejects(g.put(bytes), /read-only/);
});

test("KuboStore checks the CID Kubo reports", async () => {
  const bytes = new TextEncoder().encode("ciphertext");
  const cid = rawCid(bytes);
  const honest = fakeFetch([
    ["http://127.0.0.1:5001/api/v0/add", async (url) => {
      assert.match(url, /raw-leaves=true/);
      assert.match(url, /cid-version=1/);
      return new Response(`${JSON.stringify({ Name: "data", Hash: cid, Size: "10" })}\n`);
    }],
    ["http://127.0.0.1:5001/api/v0/block/get", async () => new Response(bytes)],
  ]);
  const k = new KuboStore("http://127.0.0.1:5001/", { fetch: honest });
  assert.equal(await k.put(bytes), cid);
  assert.deepEqual(await k.get(cid), bytes);
  const liar = fakeFetch([
    ["http://127.0.0.1:5001/api/v0/add", async () => new Response(JSON.stringify({ Hash: "bafkreiaaaa" }))],
    ["http://127.0.0.1:5001/api/v0/block/get", async () => new Response("other")],
  ]);
  const k2 = new KuboStore("http://127.0.0.1:5001", { fetch: liar });
  await assert.rejects(k2.put(bytes), /expected/);
  await assert.rejects(k2.get(cid), CidMismatchError);
});
