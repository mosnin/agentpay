// Hidden-test bundle format and the TestsShared envelope payload.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Bundle (plaintext, canonical JSON, "passpay-hidden/v1"):
//   { version, argv: [..], files: { "<repo-relative path>": "<utf8 content>" } }
// The buyer commits hiddenTestsHash = keccak256(abi.encode(salt, sha256(bundle)))
// (sdk/terms hiddenTestsCommit), encrypts the bundle with nacl.secretbox under a
// fresh bundle key (sdk/seal encryptPatch) and pins the ciphertext. After each
// draw it seals {key, cid, salt} (canonical JSON) to every member in a
// TestsShared event. A member opens its envelope, fetches the ciphertext by
// cid, decrypts it and checks the commitment before running the bundle.
// After completion the buyer reveals (salt, sha256(bundle), CID of the
// plaintext bundle) onchain.
import fs from "node:fs";
import path from "node:path";
import { bytesToHex, hexToBytes } from "viem";
import { canonicalize } from "../../sdk/jcs.mjs";
import { normalizePath } from "./glob.mjs";

export const HIDDEN_VERSION = "passpay-hidden/v1";
export const MAX_HIDDEN_FILES = 256;
/** Allowed hidden file paths: ASCII letters, digits, "_", "-", "." and "/". */
export const HIDDEN_PATH_RE = /^[A-Za-z0-9_.\-/]+$/;

/** Default argv: node's test runner in TAP mode over every .mjs/.js/.cjs test file. */
export function defaultHiddenArgv(files) {
  const tests = Object.keys(files).filter((f) => /\.(m|c)?js$/.test(f)).sort();
  return ["node", "--test", "--test-reporter=tap", ...tests];
}

/**
 * Build a bundle from a directory. Files are keyed `<basename(dir)>/<relative path>`
 * so a bundle made from `hidden/` lands at `hidden/...` in the checkout.
 * @param {string} dir
 * @param {{ argv?: string[], prefix?: string }} [o]
 * @returns {Uint8Array} canonical JSON bytes
 */
export function bundleFromDir(dir, { argv, prefix } = {}) {
  const root = path.resolve(dir);
  const pre = prefix ?? path.basename(root);
  const files = {};
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) {
        const rel = path.relative(root, abs).split(path.sep).join("/");
        files[pre ? `${pre}/${rel}` : rel] = fs.readFileSync(abs, "utf8");
      }
    }
  };
  walk(root);
  if (Object.keys(files).length === 0) throw new Error(`hidden test dir ${dir} has no files`);
  return encodeBundle({ argv: argv ?? defaultHiddenArgv(files), files });
}

/** Canonical bundle bytes. */
export function encodeBundle({ argv, files }) {
  return new TextEncoder().encode(canonicalize({ version: HIDDEN_VERSION, argv, files }));
}

/** Parse and sanity-check bundle bytes. Throws on anything unexpected. */
export function decodeBundle(bytes) {
  const b = JSON.parse(new TextDecoder().decode(bytes));
  if (b?.version !== HIDDEN_VERSION) throw new Error("not a passpay-hidden/v1 bundle");
  if (!Array.isArray(b.argv) || b.argv.length === 0 || !b.argv.every((x) => typeof x === "string" && x.length > 0))
    throw new Error("hidden bundle argv must be a non-empty string array");
  const entries = Object.entries(b.files ?? {});
  if (entries.length === 0 || entries.length > MAX_HIDDEN_FILES) throw new Error("hidden bundle has no files or too many");
  for (const [p, c] of entries) {
    const n = normalizePath(p);
    if (!n || n !== p || p.startsWith(".git/") || p === ".git") throw new Error(`hidden bundle path not allowed: ${p}`);
    // Only characters every runner can carry (a docker -v spec splits on ":"
    // and "," would split a --mount spec), so a bundle cannot fail under one
    // runner and pass under another (offchain-r2-05).
    if (!HIDDEN_PATH_RE.test(p)) throw new Error(`hidden bundle path not allowed: ${JSON.stringify(p)}`);
    if (typeof c !== "string") throw new Error(`hidden bundle file ${p} is not text`);
  }
  return b;
}

/** TestsShared envelope plaintext. */
export function encodeShare({ key, cid, salt }) {
  return new TextEncoder().encode(
    canonicalize({ key: typeof key === "string" ? key : bytesToHex(key), cid, salt }),
  );
}

/** The envelope the dApp seals (protocol/dapp/src/lib/hidden.mjs). */
export const DAPP_ENVELOPE_VERSION = "passpay.tests-envelope/v1";

/**
 * Parse a TestsShared envelope plaintext into {key: Uint8Array, cid, salt}.
 * Accepts the CLI payload {key, cid, salt} and the dApp payload
 * {v: "passpay.tests-envelope/v1", bundleKey, bundleCID, salt, bundleSha256};
 * both name the same secretbox key, ciphertext CID and commitment salt.
 */
export function decodeShare(bytes) {
  let s = JSON.parse(new TextDecoder().decode(bytes));
  if (s?.v === DAPP_ENVELOPE_VERSION) s = { key: s.bundleKey, cid: s.bundleCID, salt: s.salt };
  if (!/^0x[0-9a-fA-F]{64}$/.test(s?.key ?? "") || typeof s.cid !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(s.salt ?? ""))
    throw new Error("malformed TestsShared payload");
  return { key: hexToBytes(s.key), cid: s.cid, salt: s.salt };
}
