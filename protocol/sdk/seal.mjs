// Patch encryption, key commitments and sealed envelopes (tweetnacl).
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// encryptPatch: nacl.secretbox under a fresh 32-byte K; ciphertext = nonce(24) || box.
// sealTo: ephemeral nacl.box to an X25519 public key; envelope = ephPub(32) || nonce(24) || box.
// deriveEncKey: sign the fixed message "PassPay encryption key v1" with the wallet;
// sha256(signature bytes) is the X25519 secret key, so nothing needs storing.
import nacl from "tweetnacl";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, hexToBytes, isHex, keccak256 } from "viem";

export const ENC_KEY_MESSAGE = "PassPay encryption key v1";
export const KEY_BYTES = 32;
export const NONCE_BYTES = nacl.secretbox.nonceLength; // 24
export const ENVELOPE_OVERHEAD = 32 + nacl.box.nonceLength + nacl.box.overheadLength; // 72

/** Thrown when a patch cannot be decrypted (wrong key or tampered bytes). */
export class DecryptError extends Error {
  constructor(message = "patch decryption failed (wrong key or tampered ciphertext)") {
    super(message);
    this.name = "DecryptError";
  }
}

/** @param {Uint8Array|string} b bytes or 0x hex */
export function asBytes(b) {
  if (b instanceof Uint8Array) return b;
  if (typeof b === "string" && isHex(b)) return hexToBytes(b);
  throw new TypeError("expected Uint8Array or 0x hex");
}

function key32(K) {
  const k = asBytes(K);
  if (k.length !== KEY_BYTES) throw new TypeError(`key must be ${KEY_BYTES} bytes, got ${k.length}`);
  return k;
}

/** Fresh random 32-byte patch key. */
export function newKey() {
  return nacl.randomBytes(KEY_BYTES);
}

/**
 * @param {Uint8Array|string} K 32-byte key
 * @param {Uint8Array} bytes plaintext patch
 * @returns {{ ciphertext: Uint8Array, nonce: Uint8Array }} ciphertext already includes the nonce prefix
 */
export function encryptPatch(K, bytes) {
  const nonce = nacl.randomBytes(NONCE_BYTES);
  const box = nacl.secretbox(asBytes(bytes), nonce, key32(K));
  const ciphertext = new Uint8Array(NONCE_BYTES + box.length);
  ciphertext.set(nonce, 0);
  ciphertext.set(box, NONCE_BYTES);
  return { ciphertext, nonce };
}

/**
 * @param {Uint8Array|string} K
 * @param {Uint8Array} ciphertext nonce || box
 * @returns {Uint8Array} plaintext; throws DecryptError on a wrong key or tampering
 */
export function decryptPatch(K, ciphertext) {
  const c = asBytes(ciphertext);
  if (c.length < NONCE_BYTES + nacl.secretbox.overheadLength) throw new DecryptError("ciphertext too short");
  const out = nacl.secretbox.open(c.subarray(NONCE_BYTES), c.subarray(0, NONCE_BYTES), key32(K));
  if (!out) throw new DecryptError();
  return out;
}

/** keyCommit = keccak256(K) as 0x bytes32. */
export function keyCommit(K) {
  return keccak256(key32(K));
}

/** sha256(ciphertext) as 0x bytes32 (the onchain ciphertextHash). */
export function ciphertextHash(ciphertext) {
  return bytesToHex(sha256(asBytes(ciphertext)));
}

/**
 * Seal bytes to an X25519 public key with an ephemeral sender key.
 * @param {Uint8Array|string} recipientPub 32 bytes (or bytes32 hex from the registry)
 * @param {Uint8Array} bytes
 * @returns {Uint8Array} ephPub(32) || nonce(24) || box
 */
export function sealTo(recipientPub, bytes) {
  const pub = key32(recipientPub);
  const eph = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const box = nacl.box(asBytes(bytes), nonce, pub, eph.secretKey);
  const env = new Uint8Array(32 + nonce.length + box.length);
  env.set(eph.publicKey, 0);
  env.set(nonce, 32);
  env.set(box, 32 + nonce.length);
  return env;
}

/**
 * Open an envelope from sealTo.
 * @param {Uint8Array|string} secretKey 32-byte X25519 secret key
 * @param {Uint8Array|string} envelope
 * @returns {Uint8Array|null} null when the envelope is not for this key or was tampered with
 */
export function openSealed(secretKey, envelope) {
  const env = asBytes(envelope);
  if (env.length < ENVELOPE_OVERHEAD) return null;
  const ephPub = env.subarray(0, 32);
  const nonce = env.subarray(32, 32 + nacl.box.nonceLength);
  return nacl.box.open(env.subarray(32 + nacl.box.nonceLength), nonce, ephPub, key32(secretKey)) ?? null;
}

/** X25519 key pair from a 32-byte seed (the seed is used as the secret key). */
export function encKeyPairFromSeed(seed) {
  const kp = nacl.box.keyPair.fromSecretKey(key32(seed));
  return { publicKey: kp.publicKey, secretKey: kp.secretKey, encKey: encKeyBytes32(kp.publicKey) };
}

/**
 * Derive the X25519 key pair from a wallet signature over ENC_KEY_MESSAGE.
 * Deterministic for deterministic (RFC 6979) signers, which is every EOA wallet.
 * @param {(message: string) => Promise<string|Uint8Array>} signMessageFn
 * @returns {Promise<{ publicKey: Uint8Array, secretKey: Uint8Array, encKey: `0x${string}` }>}
 */
export async function deriveEncKey(signMessageFn) {
  const sig = await signMessageFn(ENC_KEY_MESSAGE);
  const sigBytes = asBytes(sig);
  if (sigBytes.length < 64) throw new Error("deriveEncKey: signature too short");
  return encKeyPairFromSeed(sha256(sigBytes));
}

/** Registry encKey (bytes32 hex) for a 32-byte X25519 public key. */
export function encKeyBytes32(pub) {
  return bytesToHex(key32(pub));
}
