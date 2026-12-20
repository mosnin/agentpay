// verdict.mjs: commitHash must equal VerifierPanel's keccak256(abi.encode(...)).
// UNAUDITED. TESTNET ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, keccak256, pad, toHex } from "viem";
import { OUTCOME, VERDICT, commitHash, isPassClass, newSalt, resultHash } from "../verdict.mjs";
import { canonicalize } from "../jcs.mjs";

test("verdict and outcome codes match PassTypes", () => {
  assert.deepEqual(VERDICT, { PASS: 1, FAIL: 2, PASS_PUBLIC_ONLY: 3, FLAKY: 4 });
  assert.deepEqual(OUTCOME, { NONE: 0, PASS: 1, FAIL: 2, PASS_PUBLIC_ONLY: 3, FLAKY: 4, NO_QUORUM: 5, NO_POOL: 6 });
  assert.equal(isPassClass(3), true);
  assert.equal(isPassClass(4), false);
});

test("resultHash = keccak256(utf8(jcs(result)))", () => {
  const result = { verdict: 1, runs: [{ "sum adds": "pass" }, { "sum adds": "pass" }, { "sum adds": "pass" }], logsCID: "bafkreilogs" };
  const reordered = { logsCID: "bafkreilogs", runs: result.runs, verdict: 1 };
  assert.equal(resultHash(result), keccak256(new TextEncoder().encode(canonicalize(result))));
  assert.equal(resultHash(result), resultHash(reordered));
});

test("commitHash equals the solidity abi.encode layout (hand-encoded)", () => {
  const roundId = 7n;
  const voter = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const verdict = VERDICT.PASS_PUBLIC_ONLY;
  const rh = `0x${"ab".repeat(32)}`;
  const salt = `0x${"cd".repeat(32)}`;
  // abi.encode: five static words, each left-padded to 32 bytes.
  const hand =
    pad(toHex(roundId), { size: 32 }) +
    pad(voter.toLowerCase(), { size: 32 }).slice(2) +
    pad(toHex(verdict), { size: 32 }).slice(2) +
    rh.slice(2) +
    salt.slice(2);
  assert.equal(hand.length, 2 + 5 * 64);
  assert.equal(commitHash(roundId, voter, verdict, rh, salt), keccak256(hand));
  const viaViem = keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" }],
      [roundId, voter, verdict, rh, salt],
    ),
  );
  assert.equal(commitHash(roundId, voter, verdict, rh, salt), viaViem);
  assert.equal(commitHash("7", voter.toLowerCase(), "PASS_PUBLIC_ONLY", rh, salt), viaViem);
  assert.notEqual(commitHash(8n, voter, verdict, rh, salt), viaViem, "binds roundId");
  assert.throws(() => commitHash(1n, voter, 5, rh, salt), /invalid verdict/);
  assert.match(newSalt(), /^0x[0-9a-f]{64}$/);
});
