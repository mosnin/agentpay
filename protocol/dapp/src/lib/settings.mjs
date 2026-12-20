// User settings persisted in localStorage: chosen network profile, replaceable
// RPC endpoints and IPFS gateways per profile, an optional Kubo RPC URL for
// pinning, and an optional imported deployment (deploy.mjs output).
// Pure apart from the `storage` object passed in (localStorage in the browser).
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { checkDeploymentEndpoints, parseNetworkFile } from "./network.mjs";
import { releaseOrigin } from "./origin.mjs";

export const SETTINGS_KEY = "passpay.settings.v1";
export const DEFAULT_SETTINGS = Object.freeze({ profile: "", overrides: {}, deployment: null });

/** @param {{ getItem(k: string): string|null }} storage */
export function loadSettings(storage) {
  try {
    const raw = storage?.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object") return { ...DEFAULT_SETTINGS };
    return {
      profile: typeof v.profile === "string" ? v.profile : "",
      overrides: v.overrides && typeof v.overrides === "object" ? v.overrides : {},
      deployment: v.deployment && typeof v.deployment === "object" ? v.deployment : null,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** @param {{ setItem(k: string, v: string): void }} storage */
export function saveSettings(storage, settings) {
  try {
    storage?.setItem(SETTINGS_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

/** Return new settings with `patch` merged into the overrides of `profile`. */
export function setOverride(settings, profile, patch) {
  const cur = settings.overrides?.[profile] ?? {};
  const next = { ...cur, ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined || next[k] === "" || (Array.isArray(next[k]) && !next[k].length)) delete next[k];
  return { ...settings, overrides: { ...(settings.overrides ?? {}), [profile]: next } };
}

/** Validate a pasted deploy.mjs output before storing it. */
export function importDeployment(settings, text) {
  const dep = JSON.parse(text);
  parseNetworkFile(dep); // throws on a wrong shape
  if (dep.chainId === undefined || !dep.contracts) throw new Error("not a deployment: chainId and contracts are required");
  checkDeploymentEndpoints(dep); // throws on a non-HTTPS or credentialed endpoint
  return { ...settings, deployment: dep };
}

/** Split a textarea of URLs (one per line or comma separated). */
export function urlList(text) {
  return String(text ?? "")
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * True when this page shares its browser origin with other publishers (an
 * IPFS or Arweave path gateway, or any address the release check cannot
 * vouch for). Storage on such an origin can be written by any other page
 * there, so the dApp must not read settings or cached events from it.
 */
export function isSharedOrigin(location) {
  if (!location) return false;
  try {
    return releaseOrigin(location).shared === true;
  } catch {
    return true;
  }
}

/** A Storage-like object that lives only as long as the page. */
export function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
  };
}

/** localStorage on an origin of its own; page memory on a shared origin. */
export function settingsStorage(location, storage) {
  return isSharedOrigin(location) ? memoryStorage() : storage;
}
