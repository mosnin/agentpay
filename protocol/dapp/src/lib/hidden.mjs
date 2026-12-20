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

/** The plaintext bundle format the verifier workers run (workers/lib/hidden.mjs). */
export const BUNDLE_VERSION = "passpay-hidden/v1";

/**
 * Check that bytes are a runnable hidden bundle:
 * canonical-JSON {version: "passpay-hidden/v1", argv: [string], files: {path: utf8}}.
 * `passpay post --hidden <dir>` builds one from a directory. Any other file
 * would be committed and shared but could never be run, so every verifier
 * would vote PASS_PUBLIC_ONLY and the buyer would lose the tests bond.
 * Throws with a reason; returns the parsed bundle.
 */
export function checkBundle(bytes) {
  let b;
  try {
    b = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error(`not a ${BUNDLE_VERSION} bundle (not UTF-8 JSON)`);
  }
  if (b?.version !== BUNDLE_VERSION) throw new Error(`not a ${BUNDLE_VERSION} bundle (version field)`);
  if (!Array.isArray(b.argv) || b.argv.length === 0 || !b.argv.every((x) => typeof x === "string" && x.length > 0))
    throw new Error("hidden bundle argv must be a non-empty string array");
  const files = b.files && typeof b.files === "object" && !Array.isArray(b.files) ? Object.entries(b.files) : [];
  if (files.length === 0 || files.length > 256) throw new Error("hidden bundle needs 1 to 256 files");
  for (const [p, c] of files) {
    if (typeof c !== "string") throw new Error(`hidden bundle file ${p} is not text`);
    if (!p || p.startsWith("/") || p.split("/").some((x) => x === ".." || x === "." || x === "" || x === ".git"))
      throw new Error(`hidden bundle path not allowed: ${p}`);
    // Same character set the verifier runners accept (offchain-r2-05).
    if (!/^[A-Za-z0-9_.\-/]+$/.test(p)) throw new Error(`hidden bundle path not allowed: ${JSON.stringify(p)} (use letters, digits, _ - . /)`);
  }
  return b;
}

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
