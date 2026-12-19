// Browser content access for the dApp. Reads go through the user's gateway
// list with failover and every byte is checked against its CIDv1 raw sha256.
// Pinning goes to a Kubo RPC base URL the user enters in Settings (it ends in
// the api/v0 path); the returned CID must equal the locally computed one.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { cidDigest, rawCid, verifyCid } from "../../../sdk/cid.mjs";

export const MAX_FETCH = 8 * 1024 * 1024;

/** Fetch and verify a CID through the configured gateways, in order. */
export async function gatewayGet(gateways, cid, { fetchFn = globalThis.fetch, timeoutMs = 15000 } = {}) {
  cidDigest(cid); // only CIDv1 raw sha256 is accepted
  if (!gateways?.length) throw new Error("No IPFS gateway configured (Settings)");
  let last;
  for (const g of gateways) {
    const base = String(g).replace(/\/+$/, "");
    try {
      const res = await fetchFn(`${base}/ipfs/${cid}?format=raw`, {
        headers: { accept: "application/vnd.ipld.raw" },
        credentials: "omit",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`${base} returned HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > MAX_FETCH) throw new Error(`${base} returned more than ${MAX_FETCH} bytes`);
      if (!verifyCid(cid, bytes)) throw new Error(`${base} returned bytes that do not match ${cid}`);
      return bytes;
    } catch (e) {
      last = e;
    }
  }
  throw last ?? new Error(`no gateway could serve ${cid}`);
}

/** Pin bytes on a Kubo node the user controls; returns the verified CID. */
export async function kuboPut(apiBase, bytes, { fetchFn = globalThis.fetch } = {}) {
  if (!apiBase) throw new Error("Set a Kubo RPC URL in Settings, or download the file and pin it yourself");
  const want = rawCid(bytes);
  const form = new FormData();
  form.append("file", new Blob([bytes]), "data");
  const base = String(apiBase).replace(/\/+$/, "");
  const res = await fetchFn(`${base}/add?cid-version=1&raw-leaves=true&chunker=size-1048576&pin=true&quieter=true`, {
    method: "POST",
    body: form,
    credentials: "omit",
  });
  if (!res.ok) throw new Error(`Kubo returned HTTP ${res.status}`);
  const text = await res.text();
  const last = text.trim().split("\n").pop();
  const got = JSON.parse(last).Hash;
  if (got !== want) throw new Error(`Kubo returned ${got}, expected ${want}`);
  return want;
}

/** Offer bytes as a download (pin-it-yourself mode). */
export function download(name, bytes, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
