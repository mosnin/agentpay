// Hidden test bundles for the dApp: commitment, encryption, the buyer's secret
// file and the TestsShared envelope payload. Pure.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Envelope payload (sealed to each drawn member with sealTo, emitted through
// shareTests): JCS JSON
//   {"bundleCID", "bundleKey", "bundleSha256", "salt", "v": "passpay.tests-envelope/v1"}
// bundleCID names the bundle encrypted with encryptPatch(bundleKey, bundle).
// A verifier decrypts it, checks sha256 == bundleSha256 and
// keccak256(abi.encode(salt, bundleSha256)) == the job's hiddenTestsHash.
import { bytesToHex } from "viem";
import { canonicalize } from "../../../sdk/jcs.mjs";
import { bundleSha256, hiddenTestsCommit } from "../../../sdk/terms.mjs";
import { encryptPatch, newKey } from "../../../sdk/seal.mjs";
import { rawCid } from "../../../sdk/cid.mjs";
import { newSalt } from "../../../sdk/verdict.mjs";

export const ENVELOPE_VERSION = "passpay.tests-envelope/v1";
export const SECRET_VERSION = "passpay.tests-secret/v1";

/** Commit to and encrypt a hidden bundle. */
export function prepareHidden(bundleBytes, { salt = newSalt(), key = newKey() } = {}) {
  const sha = bundleSha256(bundleBytes);
  const { ciphertext } = encryptPatch(key, bundleBytes);
  return {
    salt,
    bundleSha256: sha,
    hiddenTestsHash: hiddenTestsCommit(salt, bundleBytes),
    bundleKey: bytesToHex(key),
    ciphertext,
    bundleCID: rawCid(ciphertext),
  };
}

/** The secret file the buyer keeps (never sent anywhere by the dApp). */
export function secretFile(h, extra = {}) {
  return {
    v: SECRET_VERSION,
    warning: "Keep this file private until you reveal the hidden tests. UNAUDITED / TESTNET ONLY.",
    salt: h.salt,
    bundleSha256: h.bundleSha256,
    hiddenTestsHash: h.hiddenTestsHash,
    bundleKey: h.bundleKey,
    bundleCID: h.bundleCID,
    ...extra,
  };
}

/** Parse and check a secret file against a job's hiddenTestsHash. */
export function parseSecret(text, hiddenTestsHash) {
  const s = JSON.parse(text);
  if (s.v !== SECRET_VERSION) throw new Error("not a PassPay hidden tests secret file");
  for (const k of ["salt", "bundleSha256", "bundleKey", "bundleCID"]) if (!s[k]) throw new Error(`secret file lacks ${k}`);
  if (hiddenTestsHash && String(s.hiddenTestsHash).toLowerCase() !== String(hiddenTestsHash).toLowerCase())
    throw new Error("this secret file belongs to a different hiddenTestsHash");
  return s;
}

/** Bytes sealed to each member by shareTests. */
export function envelopePayload(secret) {
  return new TextEncoder().encode(
    canonicalize({ v: ENVELOPE_VERSION, salt: secret.salt, bundleSha256: secret.bundleSha256, bundleKey: secret.bundleKey, bundleCID: secret.bundleCID }),
  );
}
