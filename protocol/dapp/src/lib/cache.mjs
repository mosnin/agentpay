// Event cache for the dApp, keyed by chainId and deployment (escrow address and
// deployment block hash). IndexedDB in the browser, an in-memory map anywhere
// else. Bigints survive the round trip through a tagged JSON encoding.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.

const DB = "passpay-dapp";
const STORE = "events";
export const CACHE_VERSION = 1;

/** JSON with bigints tagged as {"$big": "123"}. */
export function serialize(value) {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? { $big: v.toString() } : v));
}

export function deserialize(text) {
  return JSON.parse(text, (_k, v) =>
    v && typeof v === "object" && Object.keys(v).length === 1 && typeof v.$big === "string" ? BigInt(v.$big) : v,
  );
}

let persistent = true;

/**
 * Turn IndexedDB use off (page memory only). The app does this on a shared
 * gateway origin, where any other page on the origin could write forged
 * events into the cache.
 */
export function setCachePersistence(on) {
  persistent = Boolean(on);
}

function idb() {
  return !persistent || typeof indexedDB === "undefined" ? null : indexedDB;
}

function open() {
  return new Promise((resolve, reject) => {
    const req = idb().open(DB, CACHE_VERSION);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const memory = new Map();

/**
 * @param {string} key deploymentKey(profile)
 * @returns {Promise<null | { lastBlock: bigint, lastBlockHash: string, events: any[] }>}
 */
export async function readCache(key) {
  try {
    if (!idb()) return memory.has(key) ? deserialize(memory.get(key)) : null;
    const db = await open();
    const text = await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return text ? deserialize(text) : null;
  } catch {
    return null;
  }
}

export async function writeCache(key, value) {
  const text = serialize(value);
  try {
    if (!idb()) {
      memory.set(key, text);
      return;
    }
    const db = await open();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(text, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // caching is best effort; scans always work without it
  }
}

export async function clearCache(key) {
  memory.delete(key);
  try {
    if (!idb()) return;
    const db = await open();
    await new Promise((resolve) => {
      const tx = db.transaction(STORE, "readwrite");
      if (key) tx.objectStore(STORE).delete(key);
      else tx.objectStore(STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // ignore
  }
}
