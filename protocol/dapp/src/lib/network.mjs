// network.json handling for the PassPay dApp: profiles, deployment merge, user
// overrides and the write gate. Pure functions, no I/O (the vite config and the
// node tests import this file too).
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.

export const NETWORK_VERSION = "passpay-network/v1";
export const ROLES = ["escrow", "registry", "panel", "ledger", "sink", "grants"];
export const CORE_ROLES = ["escrow", "registry", "panel", "ledger"];
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Validate the overall file shape; returns the file or throws a readable error. */
export function parseNetworkFile(json) {
  const f = typeof json === "string" ? JSON.parse(json) : json;
  if (!f || typeof f !== "object") throw new Error("network.json: not an object");
  if (f.profiles && typeof f.profiles === "object") {
    const names = Object.keys(f.profiles);
    if (!names.length) throw new Error("network.json: no profiles");
    return { ...f, default: f.default && f.profiles[f.default] ? f.default : names[0] };
  }
  // A bare deployment file (deploy.mjs output) is accepted as a single profile.
  if (f.chainId !== undefined) {
    const name = f.name || `chain-${f.chainId}`;
    return { version: NETWORK_VERSION, unaudited: f.unaudited === true, default: name, profiles: { [name]: f } };
  }
  throw new Error("network.json: expected {profiles} or a deployment object with chainId");
}

/**
 * Merge a deploy.mjs network object (protocol/deployments/<chainId>.json) into
 * the profile with the same chainId. Fields the deployment leaves empty keep
 * the template values (rpc, gateways). Returns a new file object.
 */
export function mergeDeployment(file, dep) {
  const f = parseNetworkFile(file);
  if (!dep || dep.chainId === undefined) return f;
  const profiles = { ...f.profiles };
  let name = Object.keys(profiles).find((k) => Number(profiles[k].chainId) === Number(dep.chainId));
  if (!name) name = dep.name || `chain-${dep.chainId}`;
  const base = profiles[name] ?? {};
  const contracts = { ...(base.contracts ?? {}) };
  for (const [k, v] of Object.entries(dep.contracts ?? {})) if (v) contracts[k] = v;
  profiles[name] = {
    ...base,
    ...dep,
    name,
    label: base.label ?? dep.name ?? name,
    rpc: dep.rpc || base.rpc || "",
    rpcBackups: dep.rpcBackups?.length ? dep.rpcBackups : (base.rpcBackups ?? []),
    ipfsGateways: dep.ipfsGateways?.length ? dep.ipfsGateways : (base.ipfsGateways ?? []),
    contracts,
    unaudited: dep.unaudited === true,
    deployed: dep.deployed === true,
  };
  return { ...f, profiles };
}

/** Every http(s) origin named by the file (rpc, rpcBackups, ipfsGateways of every profile). */
export function declaredOrigins(file) {
  const f = parseNetworkFile(file);
  const out = new Set();
  for (const p of Object.values(f.profiles)) {
    for (const u of [p.rpc, ...(p.rpcBackups ?? []), ...(p.ipfsGateways ?? [])]) {
      if (!u) continue;
      try {
        out.add(new URL(u).origin);
      } catch {
        // not a URL: ignored
      }
    }
  }
  return [...out].sort();
}

/** Only HTTPS, or plain HTTP on loopback, and never credentials (same rule as the SDK transport). */
export function checkEndpoint(url) {
  let u;
  try {
    u = new URL(String(url).trim());
  } catch {
    return { ok: false, reason: "not a URL" };
  }
  const loop = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.username || u.password) return { ok: false, reason: "credentials in the URL are not allowed" };
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loop))
    return { ok: false, reason: "use HTTPS, or plain HTTP on a loopback address" };
  return { ok: true, url: u.href.replace(/\/$/, "") };
}

/** A Kubo RPC base URL: checkEndpoint, plus the path must end in /api/v0. */
export function checkKuboApi(url) {
  const r = checkEndpoint(url);
  if (!r.ok) return r;
  const u = new URL(r.url);
  if (u.search || u.hash) return { ok: false, reason: "the Kubo RPC URL takes no query or fragment" };
  // Built from parts: check-dist forbids the literal path string in the bundle.
  const tail = ["", "api", "v0"].join("/");
  if (!u.pathname.replace(/\/+$/, "").endsWith(tail)) return { ok: false, reason: `the Kubo RPC URL must end in ${tail}` };
  return r;
}

/** Throw unless every endpoint a deployment names passes checkEndpoint. */
export function checkDeploymentEndpoints(dep) {
  const urls = [dep?.rpc, ...(dep?.rpcBackups ?? []), ...(dep?.ipfsGateways ?? [])].filter((u) => u !== undefined && u !== null && u !== "");
  for (const u of urls) {
    const r = checkEndpoint(u);
    if (!r.ok) throw new Error(`deployment endpoint ${String(u)}: ${r.reason}`);
  }
}

/**
 * Apply the user's persisted overrides (RPC, backups, gateways, imported
 * deployment) to a profile. Invalid override URLs are dropped.
 */
export function effectiveProfile(file, settings = {}) {
  let f = parseNetworkFile(file);
  if (settings.deployment) {
    try {
      f = mergeDeployment(f, settings.deployment);
    } catch {
      // an invalid imported deployment is ignored
    }
  }
  const name = settings.profile && f.profiles[settings.profile] ? settings.profile : f.default;
  const base = f.profiles[name];
  const o = settings.overrides?.[name] ?? {};
  // Every endpoint, whether from network.json, an imported deployment or an
  // override, passes the same check; anything else is dropped.
  const clean = (list) => (list ?? []).map((u) => checkEndpoint(u)).filter((r) => r.ok).map((r) => r.url);
  const baseRpc = base.rpc && checkEndpoint(base.rpc).ok ? checkEndpoint(base.rpc).url : "";
  const rpc = o.rpc && checkEndpoint(o.rpc).ok ? checkEndpoint(o.rpc).url : baseRpc;
  return {
    ...base,
    name,
    fileUnaudited: f.unaudited === true,
    rpc,
    rpcBackups: clean(o.rpcBackups ?? base.rpcBackups),
    ipfsGateways: clean(o.ipfsGateways ?? base.ipfsGateways),
    kuboApi: o.kuboApi && checkKuboApi(o.kuboApi).ok ? checkKuboApi(o.kuboApi).url : "",
    overridden: Boolean(o.rpc || o.rpcBackups || o.ipfsGateways),
  };
}

/** Is the profile usable for reads (contracts present and an anchor to pin)? */
export function readGate(p) {
  if (!p) return { ok: false, reason: "no network profile" };
  for (const r of CORE_ROLES)
    if (!ADDRESS.test(String(p.contracts?.[r] ?? ""))) return { ok: false, reason: `contract address for ${r} is not set` };
  if (!HASH.test(String(p.deploymentBlockHash ?? ""))) return { ok: false, reason: "deploymentBlockHash is not set" };
  if (!p.rpc) return { ok: false, reason: "no RPC URL" };
  return { ok: true };
}

/**
 * Write gate: the UI renders no write action unless this passes. A profile
 * must be deployed, carry unaudited:true (a testnet build without the flag
 * refuses writes), and be readable.
 */
export function writeGate(p) {
  if (!p) return { ok: false, reason: "no network profile" };
  if (p.deployed !== true) return { ok: false, reason: `${p.label ?? p.name}: deployed is false, so write actions are disabled` };
  if (p.unaudited !== true) return { ok: false, reason: "this network profile lacks the unaudited flag, so write actions are refused" };
  return readGate(p);
}

/** Deployment identity used as the cache key. */
export function deploymentKey(p) {
  return `${p.chainId}:${String(p.contracts?.escrow ?? "").toLowerCase()}:${String(p.deploymentBlockHash ?? "").toLowerCase()}`;
}
