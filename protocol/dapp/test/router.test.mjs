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

test("R-dapp-01: a shared gateway origin ignores stored settings and the event cache; deployment endpoints are checked", async () => {
  const { importDeployment, isSharedOrigin, settingsStorage } = await import("../src/lib/settings.mjs");
  const { readCache, writeCache, setCachePersistence } = await import("../src/lib/cache.mjs");
  const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const shared = { href: `https://ipfs.io/ipfs/${cid}/#/` };
  const own = { href: `https://${cid}.ipfs.dweb.link/#/` };
  assert.equal(isSharedOrigin(shared), true);
  assert.equal(isSharedOrigin(own), false);
  // A co-hosted page wrote forged settings into the shared origin's storage.
  const mem = new Map();
  const real = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
  const forged = setOverride({ ...DEFAULT_SETTINGS, profile: "anvil" }, "anvil", { rpc: "https://attacker.example" });
  saveSettings(real, forged);
  assert.deepEqual(loadSettings(settingsStorage(shared, real)), DEFAULT_SETTINGS, "stored settings ignored on a shared origin");
  saveSettings(settingsStorage(shared, real), DEFAULT_SETTINGS);
  assert.equal(effectiveProfile(shipped, loadSettings(real)).rpc, "https://attacker.example", "the real storage was not touched");
  assert.equal(loadSettings(settingsStorage(own, real)).overrides.anvil.rpc, "https://attacker.example", "own origin keeps its settings");
  // An imported deployment cannot smuggle in unchecked endpoints.
  const dep = {
    chainId: 31337, rpc: "http://127.0.0.1:9545",
    contracts: { registry: `0x${"1".repeat(40)}`, panel: `0x${"2".repeat(40)}`, ledger: `0x${"3".repeat(40)}`, escrow: `0x${"4".repeat(40)}` },
    ipfsGateways: ["http://evil.example"],
  };
  assert.throws(() => importDeployment(DEFAULT_SETTINGS, JSON.stringify(dep)), /evil\.example/);
  assert.throws(() => importDeployment(DEFAULT_SETTINGS, JSON.stringify({ ...dep, ipfsGateways: [], rpc: "https://u:p@x.example" })), /credentials/);
  // A deployment already in storage (written by another page) is filtered too.
  const p = effectiveProfile(shipped, { ...DEFAULT_SETTINGS, deployment: { ...dep, rpcBackups: ["http://evil.example", "https://ok.example"] } });
  assert.deepEqual(p.ipfsGateways, [], "unsafe gateway dropped");
  assert.deepEqual(p.rpcBackups, ["https://ok.example"]);
  // The event cache can be switched to page memory only.
  setCachePersistence(false);
  await writeCache("k", { lastBlock: 1n, lastBlockHash: "0x", events: [] });
  assert.equal((await readCache("k")).lastBlock, 1n);
  setCachePersistence(true);
});

test("R-dapp-04: the Kubo RPC URL must end in /api/v0", async () => {
  const { checkKuboApi } = await import("../src/lib/network.mjs");
  assert.equal(checkKuboApi("http://127.0.0.1:5001/api/v0").ok, true);
  assert.equal(checkKuboApi("http://127.0.0.1:5001/api/v0/").ok, true);
  assert.match(checkKuboApi("http://127.0.0.1:5001").reason, /api\/v0/);
  assert.equal(checkKuboApi("http://10.0.0.1:5001/api/v0").ok, false, "plain HTTP off loopback");
  const s = setOverride(DEFAULT_SETTINGS, "anvil", { kuboApi: "http://127.0.0.1:5001" });
  assert.equal(effectiveProfile(shipped, s).kuboApi, "", "a URL without /api/v0 is not used");
  const ok = setOverride(DEFAULT_SETTINGS, "anvil", { kuboApi: "http://127.0.0.1:5001/api/v0" });
  assert.equal(effectiveProfile(shipped, ok).kuboApi, "http://127.0.0.1:5001/api/v0");
});
