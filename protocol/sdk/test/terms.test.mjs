// terms.mjs. UNAUDITED. TESTNET ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import {
  TERMS_SCHEMA,
  TermsError,
  assertValidTerms,
  checkTermsMatchJob,
  hiddenTestsCommit,
  postJobValue,
  parseTermsBytes,
  termsBytes,
  termsHash,
  toJobParams,
  validateTerms,
} from "../terms.mjs";
import { canonicalize } from "../jcs.mjs";
import { NOW, validTerms } from "./helpers.mjs";

test("schema file and exported TERMS_SCHEMA are the same document", () => {
  const onDisk = JSON.parse(fs.readFileSync(new URL("../schema/code-tests-v1.json", import.meta.url), "utf8"));
  assert.deepEqual(TERMS_SCHEMA, onDisk);
  assert.equal(TERMS_SCHEMA.title, "passpay.code-tests/v1");
});

test("a valid fixture passes ajv and the semantic checks", () => {
  const r = validateTerms(validTerms(), { now: NOW });
  assert.deepEqual(r, { valid: true, errors: [] });
  const withHidden = validTerms({ hiddenTests: { hash: `0x${"11".repeat(32)}` }, testsBond: "5", image: { digest: `ghcr.io/x/runner@sha256:${"ab".repeat(32)}` } });
  // Hidden tests double the run budget, so the commit window must cover (1 + 3) x 120 x 2 + 120 slack.
  assert.equal(validateTerms(withHidden).valid, false);
  withHidden.windows = { ...withHidden.windows, commit: 1080 };
  assert.deepEqual(validateTerms(withHidden), { valid: true, errors: [] });
});

test("missing requiredTests fails", () => {
  const t = validTerms();
  delete t.test.requiredTests;
  const r = validateTerms(t);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.includes("requiredTests")), r.errors.join("\n"));
  assert.equal(validateTerms(validTerms({ test: { argv: ["node"], requiredTests: [] } })).valid, false);
  assert.throws(() => assertValidTerms(t), TermsError);
});

test("schema and semantic rejections", () => {
  const bad = [
    validTerms({ extra: 1 }),
    validTerms({ runs: 2 }),
    validTerms({ reward: "1.5" }),
    validTerms({ reward: 100 }),
    validTerms({ reward: "0" }),
    validTerms({ escrow: "0x1234" }),
    validTerms({ repo: { url: "x", commit: "main" } }),
    validTerms({ testsBond: "1" }), // testsBond without hidden tests
    validTerms({ hiddenTests: { hash: `0x${"11".repeat(32)}` } }), // hidden tests without a testsBond
    validTerms({ appealBond: "1" }), // below verifierFee
    validTerms({ windows: { commit: 599, reveal: 600, challenge: 3600, claim: 3600 } }),
    validTerms({ windows: { commit: 600, reveal: 600, challenge: 8 * 86400, claim: 3600 } }),
  ];
  for (const t of bad) assert.equal(validateTerms(t).valid, false, JSON.stringify(t).slice(0, 200));
  assert.equal(validateTerms(validTerms({ deadline: NOW + 61 * 86400 }), { now: NOW }).valid, false);
  assert.equal(validateTerms(validTerms({ deadline: NOW + 1200 }), { now: NOW }).valid, false);
});

test("termsHash = keccak256(utf8(jcs)) and parseTermsBytes checks the hash", () => {
  const t = validTerms();
  assert.equal(termsHash(t), keccak256(new TextEncoder().encode(canonicalize(t))));
  assert.deepEqual(parseTermsBytes(termsBytes(t), termsHash(t)), t);
  assert.throws(() => parseTermsBytes(termsBytes(t), `0x${"00".repeat(32)}`), TermsError);
  const pretty = new TextEncoder().encode(JSON.stringify(t, null, 2));
  assert.throws(() => parseTermsBytes(pretty, keccak256(pretty)), /canonical/);
});

test("hiddenTestsCommit matches an independent viem encodeAbiParameters computation", () => {
  const salt = `0x${"42".repeat(32)}`;
  const bundle = new TextEncoder().encode("hidden test bundle bytes\n");
  const digest = `0x${createHash("sha256").update(bundle).digest("hex")}`;
  const expected = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [salt, digest]));
  assert.equal(hiddenTestsCommit(salt, bundle), expected);
  // Hand-check the layout: abi.encode of two bytes32 is their plain concatenation.
  assert.equal(hiddenTestsCommit(salt, bundle), keccak256(`${salt}${digest.slice(2)}`));
});

function onchainJob(t, patch = {}) {
  return {
    termsHash: termsHash(t),
    reward: BigInt(t.reward),
    verifierFee: BigInt(t.verifierFee),
    claimBond: BigInt(t.claimBond),
    appealBond: BigInt(t.appealBond),
    testsBond: BigInt(t.testsBond),
    hiddenTestsHash: `0x${"00".repeat(32)}`,
    deadline: BigInt(t.deadline),
    w: { ...t.windows },
    ...patch,
  };
}

test("checkTermsMatchJob passes on a match and throws a descriptive reward mismatch", () => {
  const t = validTerms();
  assert.equal(checkTermsMatchJob(t, onchainJob(t), { chainId: 31337, escrow: t.escrow, asset: t.asset }), true);
  assert.throws(
    () => checkTermsMatchJob(t, onchainJob(t, { reward: BigInt(t.reward) + 1n })),
    (e) => e instanceof TermsError && /reward: terms 1000000000000000000 != onchain 1000000000000000001/.test(e.message),
  );
  assert.throws(() => checkTermsMatchJob(t, onchainJob(t, { w: { ...t.windows, claim: 7200 } })), /windows.claim/);
  assert.throws(() => checkTermsMatchJob(t, onchainJob(t, { hiddenTestsHash: toHex(1, { size: 32 }) })), /hiddenTestsHash/);
  assert.throws(() => checkTermsMatchJob(t, onchainJob(t), { chainId: 8453 }), /chainId/);
  assert.throws(() => checkTermsMatchJob(t, onchainJob(t, { termsHash: `0x${"aa".repeat(32)}` })), /termsHash/);
});

test("toJobParams and postJobValue", () => {
  const t = validTerms({ hiddenTests: { hash: `0x${"11".repeat(32)}` }, testsBond: "7" });
  const p = toJobParams(t, { controller: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", termsCID: "bafkreitest" });
  assert.equal(p.termsHash, termsHash(t));
  assert.equal(p.reward, 10n ** 18n);
  assert.equal(p.testsBond, 7n);
  assert.equal(p.hiddenTestsHash, `0x${"11".repeat(32)}`);
  assert.equal(p.refundTo, p.controller);
  assert.deepEqual(p.windows, t.windows);
  assert.equal(postJobValue(t), 10n ** 18n + 7n + 3n * 10n ** 16n);
  assert.throws(() => toJobParams(t, { controller: p.controller }), /termsCID/);
});
