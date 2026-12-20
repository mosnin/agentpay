// Verdict enum, resultHash and the commit-reveal hash.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// commitHash must equal VerifierPanel's
//   keccak256(abi.encode(roundId, member, verdict, resultHash, salt))
// with types (uint256, address, uint8, bytes32, bytes32).
import { bytesToHex, encodeAbiParameters, getAddress, keccak256 } from "viem";
import { canonicalize } from "./jcs.mjs";

/** Verdicts a verifier reveals (PassTypes PASS..FLAKY). */
export const VERDICT = Object.freeze({ PASS: 1, FAIL: 2, PASS_PUBLIC_ONLY: 3, FLAKY: 4 });
/** Round outcomes returned by resolve (PassTypes OUT_*). */
export const OUTCOME = Object.freeze({
  NONE: 0,
  PASS: 1,
  FAIL: 2,
  PASS_PUBLIC_ONLY: 3,
  FLAKY: 4,
  NO_QUORUM: 5,
  NO_POOL: 6,
});
export const VERDICT_NAME = Object.freeze(Object.fromEntries(Object.entries(VERDICT).map(([k, v]) => [v, k])));
export const OUTCOME_NAME = Object.freeze(Object.fromEntries(Object.entries(OUTCOME).map(([k, v]) => [v, k])));

/** PASS and PASS_PUBLIC_ONLY are pass-class. */
export function isPassClass(v) {
  return Number(v) === VERDICT.PASS || Number(v) === VERDICT.PASS_PUBLIC_ONLY;
}

/** Accepts 1..4 or a name like "PASS". */
export function verdictCode(v) {
  const n = typeof v === "string" ? VERDICT[v] : Number(v);
  if (!(n >= 1 && n <= 4) || !Number.isInteger(n)) throw new Error(`invalid verdict ${v}`);
  return n;
}

/**
 * resultHash = keccak256(utf8(jcs(result))), result = {verdict, runs:[{testId: status}], logsCID}.
 * @param {unknown} result
 */
export function resultHash(result) {
  return keccak256(new TextEncoder().encode(canonicalize(result)));
}

/**
 * @param {bigint|number|string} roundId
 * @param {string} voter address
 * @param {number|string} verdict
 * @param {`0x${string}`} resultHashHex bytes32
 * @param {`0x${string}`} salt bytes32
 */
export function commitHash(roundId, voter, verdict, resultHashHex, salt) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" }],
      [BigInt(roundId), getAddress(voter), verdictCode(verdict), resultHashHex, salt],
    ),
  );
}

/** Fresh random 32-byte salt as 0x hex. */
export function newSalt() {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return bytesToHex(b);
}
