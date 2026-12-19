// seal.mjs. UNAUDITED. TESTNET ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import nacl from "tweetnacl";
import { keccak256, bytesToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  DecryptError,
  ENC_KEY_MESSAGE,
  ciphertextHash,
  decryptPatch,
  deriveEncKey,
  encKeyBytes32,
  encryptPatch,
  keyCommit,
  newKey,
  openSealed,
  sealTo,
} from "../seal.mjs";

const patch = new TextEncoder().encode("diff --git a/src/sum.js b/src/sum.js\n-  return a - b;\n+  return a + b;\n");
// anvil dev account 0 (well-known test key, never used outside local anvil)
const ANVIL0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

test("patch encrypt and decrypt round trip; nonce is prepended", () => {
  const K = newKey();
  assert.equal(K.length, 32);
  const { ciphertext, nonce } = encryptPatch(K, patch);
  assert.deepEqual(ciphertext.subarray(0, 24), nonce);
  assert.equal(ciphertext.length, 24 + 16 + patch.length);
  assert.deepEqual(decryptPatch(K, ciphertext), patch);
  assert.deepEqual(decryptPatch(bytesToHex(K), bytesToHex(ciphertext)), patch);
  assert.match(ciphertextHash(ciphertext), /^0x[0-9a-f]{64}$/);
});

test("a wrong K or tampered ciphertext fails", () => {
  const K = newKey();
  const { ciphertext } = encryptPatch(K, patch);
  assert.throws(() => decryptPatch(newKey(), ciphertext), DecryptError);
  const tampered = ciphertext.slice();
  tampered[30] ^= 1;
  assert.throws(() => decryptPatch(K, tampered), DecryptError);
  assert.throws(() => decryptPatch(K, ciphertext.subarray(0, 10)), DecryptError);
});

test("keyCommit equals keccak256(K)", () => {
  const K = newKey();
  assert.equal(keyCommit(K), keccak256(K));
  assert.equal(keyCommit(bytesToHex(K)), keccak256(bytesToHex(K)));
});

test("sealTo and openSealed round trip; a wrong recipient key returns null", () => {
  const alice = nacl.box.keyPair();
  const mallory = nacl.box.keyPair();
  const K = newKey();
  const env = sealTo(alice.publicKey, K);
  assert.equal(env.length, 32 + 24 + 16 + 32);
  assert.deepEqual(openSealed(alice.secretKey, env), K);
  assert.equal(openSealed(mallory.secretKey, env), null);
  // bytes32 hex (as stored in BondRegistry.encKey) works as the recipient key
  const env2 = sealTo(encKeyBytes32(alice.publicKey), K);
  assert.deepEqual(openSealed(alice.secretKey, bytesToHex(env2)), K);
  const bad = env.slice();
  bad[bad.length - 1] ^= 1;
  assert.equal(openSealed(alice.secretKey, bad), null);
  assert.equal(openSealed(alice.secretKey, new Uint8Array(10)), null);
});

test("deriveEncKey is deterministic for the same signature and signs the fixed message", async () => {
  const account = privateKeyToAccount(ANVIL0);
  const seen = [];
  const sign = async (message) => {
    seen.push(message);
    return account.signMessage({ message });
  };
  const a = await deriveEncKey(sign);
  const b = await deriveEncKey(sign);
  assert.deepEqual(seen, [ENC_KEY_MESSAGE, ENC_KEY_MESSAGE]);
  assert.equal(ENC_KEY_MESSAGE, "PassPay encryption key v1");
  assert.deepEqual(a.secretKey, b.secretKey);
  assert.equal(a.encKey, b.encKey);
  assert.equal(a.encKey, encKeyBytes32(a.publicKey));
  const other = await deriveEncKey((m) => privateKeyToAccount(`0x${"59".repeat(32)}`).signMessage({ message: m }));
  assert.notEqual(other.encKey, a.encKey);
  // A derived key can open what was sealed to its public key.
  const K = newKey();
  assert.deepEqual(openSealed(a.secretKey, sealTo(a.encKey, K)), K);
});
