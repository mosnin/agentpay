// Content stores addressed by CIDv1 raw sha256. get() ALWAYS verifies the bytes.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
//   interface Store { put(bytes) => Promise<cid>; get(cid) => Promise<Uint8Array> }
//
// DirStore(dir)        node only: one file per CID. Stands in for IPFS in tests.
// KuboStore(apiUrl)    Kubo RPC /api/v0/add (raw-leaves, cid-version=1) then a CID check.
// GatewayStore(urls[]) read-only, trustless raw block fetch with failover.
import { rawCid, verifyCid, cidDigest } from "./cid.mjs";

/** Thrown when fetched bytes do not hash to the requested CID. */
export class CidMismatchError extends Error {
  constructor(cid, where = "store") {
    super(`content from ${where} does not match CID ${cid}`);
    this.name = "CidMismatchError";
    this.cid = cid;
  }
}

function u8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (typeof bytes === "string") return new TextEncoder().encode(bytes);
  throw new TypeError("expected Uint8Array or string");
}

/** Largest single raw block Kubo and gateways reliably accept (1 MiB). */
export const MAX_RAW_BLOCK = 1024 * 1024;

export class DirStore {
  /** @param {string} dir */
  constructor(dir) {
    this.dir = dir;
    this.label = "local DirStore (stands in for IPFS)";
  }
  async #fs() {
    const [fs, path] = await Promise.all([import("node:fs/promises"), import("node:path")]);
    await fs.mkdir(this.dir, { recursive: true });
    return { fs, path };
  }
  /** @param {Uint8Array|string} bytes */
  async put(bytes) {
    const b = u8(bytes);
    const cid = rawCid(b);
    const { fs, path } = await this.#fs();
    const file = path.join(this.dir, cid);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tmp, b);
    await fs.rename(tmp, file);
    return cid;
  }
  /** @param {string} cid */
  async get(cid) {
    cidDigest(cid); // throws on a malformed or non-raw CID (also blocks path tricks)
    const { fs, path } = await this.#fs();
    const bytes = new Uint8Array(await fs.readFile(path.join(this.dir, cid)));
    if (!verifyCid(cid, bytes)) throw new CidMismatchError(cid, `DirStore ${this.dir}`);
    return bytes;
  }
  async has(cid) {
    try {
      await this.get(cid);
      return true;
    } catch {
      return false;
    }
  }
}

async function readBounded(res, max) {
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > max) throw new Error(`response exceeds ${max} bytes`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > max) throw new Error(`response exceeds ${max} bytes`);
  return buf;
}

export class KuboStore {
  /**
   * @param {string} apiUrl e.g. http://127.0.0.1:5001
   * @param {{ fetch?: typeof fetch, timeoutMs?: number, maxBytes?: number }} [opts]
   */
  constructor(apiUrl, opts = {}) {
    this.api = String(apiUrl).replace(/\/+$/, "");
    this.fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxBytes = opts.maxBytes ?? MAX_RAW_BLOCK;
  }
  async put(bytes) {
    const b = u8(bytes);
    if (b.length > this.maxBytes)
      throw new Error(`KuboStore.put: ${b.length} bytes exceeds the single raw block limit ${this.maxBytes}`);
    const expected = rawCid(b);
    const form = new FormData();
    form.append("file", new Blob([b]), "data");
    const q = "cid-version=1&raw-leaves=true&hash=sha2-256&pin=true&chunker=size-1048576";
    const res = await this.fetch(`${this.api}/api/v0/add?${q}`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Kubo add failed: HTTP ${res.status}`);
    const lines = (await res.text()).trim().split("\n").filter(Boolean);
    const last = JSON.parse(lines[lines.length - 1]);
    if (last.Hash !== expected) throw new Error(`Kubo returned CID ${last.Hash}, expected ${expected}`);
    return expected;
  }
  async get(cid) {
    cidDigest(cid);
    const res = await this.fetch(`${this.api}/api/v0/block/get?arg=${encodeURIComponent(cid)}`, {
      method: "POST",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Kubo block/get failed: HTTP ${res.status}`);
    const bytes = await readBounded(res, this.maxBytes);
    if (!verifyCid(cid, bytes)) throw new CidMismatchError(cid, "Kubo");
    return bytes;
  }
}

export class GatewayStore {
  /**
   * @param {string[]} urls gateway base URLs (path style, e.g. https://ipfs.io)
   * @param {{ fetch?: typeof fetch, timeoutMs?: number, maxBytes?: number }} [opts]
   */
  constructor(urls, opts = {}) {
    if (!Array.isArray(urls) || urls.length === 0) throw new Error("GatewayStore needs at least one gateway URL");
    this.urls = urls.map((u) => String(u).replace(/\/+$/, ""));
    this.fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.maxBytes = opts.maxBytes ?? MAX_RAW_BLOCK;
    this.last = null;
  }
  async put() {
    throw new Error("GatewayStore is read-only");
  }
  async get(cid) {
    cidDigest(cid);
    const order = this.last ? [this.last, ...this.urls.filter((u) => u !== this.last)] : this.urls;
    let lastErr;
    for (const base of order) {
      try {
        const res = await this.fetch(`${base}/ipfs/${cid}?format=raw`, {
          headers: { accept: "application/vnd.ipld.raw" },
          credentials: "omit",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`gateway ${base} returned HTTP ${res.status}`);
        const bytes = await readBounded(res, this.maxBytes);
        if (!verifyCid(cid, bytes)) throw new CidMismatchError(cid, base);
        this.last = base;
        return bytes;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr ?? new Error("no gateway could serve the CID");
  }
}

/**
 * Pick a store from a CLI-style spec: a directory path, or an http(s) Kubo API URL.
 * @param {string} spec
 */
export function storeFromSpec(spec) {
  if (/^https?:\/\//i.test(spec)) return new KuboStore(spec);
  return new DirStore(spec);
}
