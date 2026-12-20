// CIDv1 raw sha256 helpers.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Provenance: adapted from agenteconomy src/cid.js (commit 301038f), functions
// rawCID and rawBlockDigest. Changes: ethers replaced by @noble/hashes and viem,
// the CID is computed from the content bytes (not a precomputed root), and
// verification is added. See protocol/vendor/agenteconomy.json.
import { CID } from "multiformats/cid";
import { create as createDigest } from "multiformats/hashes/digest";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, hexToBytes } from "viem";

export const RAW_CODEC = 0x55;
export const SHA2_256 = 0x12;

function u8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (typeof bytes === "string") return new TextEncoder().encode(bytes);
  throw new TypeError("expected Uint8Array or string");
}

/** CIDv1 (raw codec, sha2-256) of bytes, base32 string. */
export function rawCid(bytes) {
  return CID.createV1(RAW_CODEC, createDigest(SHA2_256, sha256(u8(bytes)))).toString();
}

/** CIDv1 raw sha256 from a 0x sha256 digest. */
export function cidFromDigest(digestHex) {
  const d = hexToBytes(digestHex);
  if (d.length !== 32) throw new Error("sha256 digest must be 32 bytes");
  return CID.createV1(RAW_CODEC, createDigest(SHA2_256, d)).toString();
}

/**
 * The 0x sha256 digest inside a CIDv1 raw sha256. Throws for any other CID kind.
 * @param {string} cid
 */
export function cidDigest(cid) {
  let parsed;
  try {
    parsed = CID.parse(String(cid).trim());
  } catch (e) {
    throw new Error(`not a CID: ${cid}`);
  }
  if (parsed.version !== 1 || parsed.code !== RAW_CODEC || parsed.multihash.code !== SHA2_256 || parsed.multihash.size !== 32)
    throw new Error(`expected a CIDv1 raw sha256, got ${cid}`);
  return bytesToHex(parsed.multihash.digest);
}

/** True when `bytes` hash to `cid` (CIDv1 raw sha256 only). */
export function verifyCid(cid, bytes) {
  try {
    return cidDigest(cid) === bytesToHex(sha256(u8(bytes)));
  } catch {
    return false;
  }
}
