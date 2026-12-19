// Hash router and network profile helpers. UNAUDITED / TESTNET ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { href, parseHash } from "../src/router.mjs";
import { checkEndpoint, declaredOrigins, effectiveProfile, mergeDeployment, parseNetworkFile, readGate, writeGate } from "../src/lib/network.mjs";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, setOverride } from "../src/lib/settings.mjs";

test("parses #/job/12 and #/agent/0xabc", () => {
  assert.deepEqual(parseHash("#/job/12"), { name: "job", params: { id: "12" }, query: {}, path: "/job/12" });
  assert.deepEqual(parseHash("#/agent/0xabc"), { name: "agent", params: { address: "0xabc" }, query: {}, path: "/agent/0xabc" });
});

test("parses the other routes, queries and junk", () => {
  for (const [h, name] of [["", "jobs"], ["#", "jobs"], ["#/", "jobs"], ["#/post", "post"], ["#/verifiers", "verifiers"], ["#/withdraw", "withdraw"], ["#/settings", "settings"], ["#/job/12/", "job"]])
    assert.equal(parseHash(h).name, name, h);
  assert.deepEqual(parseHash("#/?status=Open&min=5").query, { status: "Open", min: "5" });
  assert.equal(parseHash("#/job/007").params.id, "7");
  for (const h of ["#/job/abc", "#/job/-1", "#/agent/abc", "#/agent/0x", "#/nope", "#/job/1/extra", "#/%E0%A4%A"])
    assert.equal(parseHash(h).name, "notfound", h);
});

test("href round trips through parseHash", () => {
  assert.equal(href("job", { id: 12n }), "#/job/12");
  assert.equal(href("agent", { address: "0xabc" }), "#/agent/0xabc");
  assert.equal(href("jobs", {}, { status: "Open", min: "", max: undefined }), "#/?status=Open");
  for (const [n, p] of [["job", { id: "3" }], ["agent", { address: "0x00000000000000000000000000000000000000aa" }], ["post", {}], ["withdraw", {}]])
    assert.equal(parseHash(href(n, p)).name, n);
  assert.throws(() => href("nope"));
});

const shipped = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../public/network.json", import.meta.url)), "utf8"));

test("shipped network.json: anvil and base-sepolia profiles, nothing deployed, writes refused", () => {
  const f = parseNetworkFile(shipped);
  assert.equal(f.unaudited, true);
  assert.equal(f.profiles.anvil.chainId, 31337);
  assert.equal(f.profiles["base-sepolia"].chainId, 84532);
  for (const p of Object.values(f.profiles)) {
    assert.equal(p.deployed, false);
    assert.equal(p.unaudited, true);
    assert.equal(writeGate(p).ok, false);
    assert.match(writeGate(p).reason, /deployed is false/);
  }
  assert.ok(Object.values(f.profiles["base-sepolia"].contracts).every((a) => a === ""), "no public contract addresses");
});

test("a deploy.mjs output fills the anvil profile and unlocks writes; a missing unaudited flag refuses them", () => {
  const dep = {
    chainId: 31337, name: "anvil", rpc: "http://127.0.0.1:9545", rpcBackups: [],
    contracts: { registry: `0x${"1".repeat(40)}`, panel: `0x${"2".repeat(40)}`, ledger: `0x${"3".repeat(40)}`, escrow: `0x${"4".repeat(40)}` },
    codeHashes: {}, deploymentBlock: 1, deploymentBlockHash: `0x${"a".repeat(64)}`,
    asset: { address: `0x${"0".repeat(40)}`, symbol: "ETH", decimals: 18 }, ipfsGateways: [], unaudited: true, deployed: true,
  };
  const f = mergeDeployment(shipped, dep);
  assert.equal(f.profiles.anvil.contracts.escrow, dep.contracts.escrow);
  assert.equal(f.profiles.anvil.rpc, "http://127.0.0.1:9545");
  assert.deepEqual(f.profiles.anvil.ipfsGateways, shipped.profiles.anvil.ipfsGateways, "template gateways kept");
  assert.equal(writeGate(f.profiles.anvil).ok, true);
  assert.equal(f.profiles["base-sepolia"].deployed, false, "other profiles untouched");
  const noFlag = mergeDeployment(shipped, { ...dep, unaudited: undefined });
  assert.match(writeGate(noFlag.profiles.anvil).reason, /unaudited/);
  assert.equal(readGate(f.profiles["base-sepolia"]).ok, false);
  assert.ok(declaredOrigins(f).includes("http://127.0.0.1:9545"));
});

test("user overrides replace RPC and gateways, persist, and reject unsafe URLs", () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
  assert.deepEqual(loadSettings(storage), DEFAULT_SETTINGS);
  let s = setOverride(DEFAULT_SETTINGS, "anvil", { rpc: "http://localhost:7545", ipfsGateways: ["https://gw.example", "http://evil.example", "nope"] });
  saveSettings(storage, s);
  s = loadSettings(storage);
  const p = effectiveProfile(shipped, s);
  assert.equal(p.rpc, "http://localhost:7545");
  assert.deepEqual(p.ipfsGateways, ["https://gw.example"], "plain HTTP off loopback and non URLs are dropped");
  assert.equal(p.overridden, true);
  assert.equal(checkEndpoint("https://user:pw@x.example").ok, false);
  assert.equal(effectiveProfile(shipped, { profile: "base-sepolia" }).chainId, 84532);
  storage.setItem("passpay.settings.v1", "{not json");
  assert.deepEqual(loadSettings(storage), DEFAULT_SETTINGS, "corrupt settings fall back to defaults");
});
