// PassPay terms (schema passpay.code-tests/v1): validation, canonical hashing,
// the hidden-tests commitment, the onchain job cross-check and JobParams.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// The validator is ported from lib/validation.ts (ajv 2020 + ajv-formats) without
// "server-only"; unlike that lenient artifact validator, terms validation is
// strict: the schema is ours and additional properties are rejected.
import Ajv2020Import from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, encodeAbiParameters, getAddress, keccak256, zeroHash } from "viem";
import { canonicalize } from "./jcs.mjs";
import TERMS_SCHEMA_JSON from "./schema/code-tests-v1.json" with { type: "json" };

const Ajv2020 = Ajv2020Import.default ?? Ajv2020Import;
const addFormats = addFormatsImport.default ?? addFormatsImport;

export const TERMS_VERSION = "passpay.code-tests/v1";
export const TERMS_KIND = "code-tests";
/** JSON Schema (2020-12) for passpay.code-tests/v1. */
export const TERMS_SCHEMA = TERMS_SCHEMA_JSON;

/** Onchain window and deadline bounds (protocol lifecycle, PARAMETERS). */
export const BOUNDS = Object.freeze({
  commit: [600, 3 * 86400],
  reveal: [600, 3 * 86400],
  challenge: [3600, 7 * 86400],
  claim: [3600, 7 * 86400],
  maxDeadlineAhead: 60 * 86400,
  deadlineSlack: 3600,
});

let validator;
function compiled() {
  if (!validator) {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    validator = ajv.compile(TERMS_SCHEMA);
  }
  return validator;
}

/** Thrown by assertValidTerms and checkTermsMatchJob. */
export class TermsError extends Error {
  /** @param {string} message @param {string[]} [errors] */
  constructor(message, errors = []) {
    super(message);
    this.name = "TermsError";
    this.errors = errors;
  }
}

/**
 * Validate terms against the schema plus the semantic rules the escrow enforces.
 * @param {any} t
 * @param {{ now?: number|bigint }} [opts] when `now` (unix seconds) is given the deadline bounds are checked too
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateTerms(t, opts = {}) {
  const validate = compiled();
  if (!validate(t)) {
    const errors = (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}${e.params?.missingProperty ? ` (${e.params.missingProperty})` : ""}`);
    return { valid: false, errors };
  }
  const errors = [];
  if (BigInt(t.reward) === 0n) errors.push("/reward must be > 0");
  if (BigInt(t.verifierFee) === 0n) errors.push("/verifierFee must be > 0");
  if (BigInt(t.appealBond) < BigInt(t.verifierFee)) errors.push("/appealBond must be >= verifierFee");
  const hidden = t.hiddenTests && BigInt(t.hiddenTests.hash) !== 0n;
  if (hidden && BigInt(t.testsBond) === 0n) errors.push("/testsBond must be > 0 when hiddenTests is set");
  if (!hidden && BigInt(t.testsBond) !== 0n) errors.push("/testsBond must be 0 without hiddenTests");
  for (const k of ["commit", "reveal", "challenge", "claim"]) {
    const [lo, hi] = BOUNDS[k];
    if (t.windows[k] < lo || t.windows[k] > hi) errors.push(`/windows/${k} must be in [${lo}, ${hi}]`);
  }
  // Every run must fit in the commit window, or honest members miss their
  // commit and lose their locks (offchain-r2-03).
  if (runBudgetSec(t) + RUN_SLACK_SEC > t.windows.commit)
    errors.push(`/timeoutSec x (setup + runs)${hidden ? " x 2" : ""} = ${runBudgetSec(t)}s plus ${RUN_SLACK_SEC}s must fit in /windows/commit`);
  if (opts.now !== undefined) {
    const now = Number(opts.now);
    if (t.deadline > now + BOUNDS.maxDeadlineAhead) errors.push("/deadline must be <= now + 60 days");
    if (t.deadline < now + t.windows.commit + t.windows.reveal + BOUNDS.deadlineSlack)
      errors.push("/deadline must be >= now + commit + reveal + 1h");
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Worst-case seconds a verifier spends running the bounty's commands:
 * (setup steps + runs) x timeoutSec, twice when hidden tests are committed
 * (the hidden tree repeats setup and runs).
 */
export function runBudgetSec(t) {
  const hidden = t.hiddenTests && BigInt(t.hiddenTests.hash) !== 0n;
  return ((t.setup?.length ?? 0) + Number(t.runs ?? 3)) * Number(t.timeoutSec) * (hidden ? 2 : 1);
}

/** Seconds of the commit window kept free for cloning, applying and committing. */
export const RUN_SLACK_SEC = 120;

/** validateTerms that throws a TermsError listing every problem. */
export function assertValidTerms(t, opts) {
  const r = validateTerms(t, opts);
  if (!r.valid) throw new TermsError(`invalid terms: ${r.errors.join("; ")}`, r.errors);
  return t;
}

/** UTF-8 bytes of the JCS canonical form (what gets pinned). */
export function termsBytes(t) {
  return new TextEncoder().encode(canonicalize(t));
}

/** termsHash = keccak256(utf8(jcs(terms))) as 0x bytes32. */
export function termsHash(t) {
  return keccak256(termsBytes(t));
}

function toU8(b) {
  if (b instanceof Uint8Array) return b;
  if (typeof b === "string") return new TextEncoder().encode(b);
  throw new TypeError("expected Uint8Array or string");
}

/**
 * hiddenTestsHash = keccak256(abi.encode(bytes32 salt, bytes32 sha256(bundle))).
 * @param {`0x${string}`} salt bytes32 hex
 * @param {Uint8Array|string} bundleBytes
 */
export function hiddenTestsCommit(salt, bundleBytes) {
  const digest = bytesToHex(sha256(toU8(bundleBytes)));
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [salt, digest]));
}

/** sha256 of a bundle as 0x bytes32 (the value revealHiddenTests takes). */
export function bundleSha256(bundleBytes) {
  return bytesToHex(sha256(toU8(bundleBytes)));
}

const pick = (o, ...names) => {
  for (const n of names) if (o != null && o[n] !== undefined) return o[n];
  return undefined;
};

/**
 * Throw a TermsError naming every field where the onchain job disagrees with the
 * terms. `job` is the decoded escrow `job(jobId)` struct (or JobPosted args);
 * `ctx` may carry the deployment's chainId, escrow and asset.
 * @param {any} terms
 * @param {any} job
 * @param {{ chainId?: number, escrow?: string, asset?: string, termsHash?: string }} [ctx]
 */
export function checkTermsMatchJob(terms, job, ctx = {}) {
  const mism = [];
  const eqBig = (name, a, b) => {
    if (b === undefined) return;
    if (BigInt(a) !== BigInt(b)) mism.push(`${name}: terms ${BigInt(a)} != onchain ${BigInt(b)}`);
  };
  const eqAddr = (name, a, b) => {
    if (b === undefined) return;
    if (getAddress(a) !== getAddress(b)) mism.push(`${name}: terms ${a} != onchain ${b}`);
  };
  const onchainHash = pick(job, "termsHash") ?? ctx.termsHash;
  if (onchainHash !== undefined && termsHash(terms).toLowerCase() !== String(onchainHash).toLowerCase())
    mism.push(`termsHash: terms ${termsHash(terms)} != onchain ${onchainHash}`);
  if (ctx.chainId !== undefined && Number(ctx.chainId) !== terms.chainId) mism.push(`chainId: terms ${terms.chainId} != network ${ctx.chainId}`);
  eqAddr("escrow", terms.escrow, ctx.escrow);
  eqAddr("asset", terms.asset, pick(job, "asset") ?? ctx.asset);
  for (const f of ["reward", "verifierFee", "claimBond", "appealBond", "testsBond", "deadline"]) eqBig(f, terms[f], pick(job, f));
  const hidden = terms.hiddenTests?.hash ?? zeroHash;
  const onHidden = pick(job, "hiddenTestsHash");
  if (onHidden !== undefined && String(onHidden).toLowerCase() !== hidden.toLowerCase())
    mism.push(`hiddenTestsHash: terms ${hidden} != onchain ${onHidden}`);
  const w = pick(job, "windows", "w");
  if (w !== undefined) {
    for (const k of ["commit", "reveal", "challenge", "claim"]) eqBig(`windows.${k}`, terms.windows[k], w[k]);
  }
  if (mism.length) throw new TermsError(`terms do not match the onchain job: ${mism.join("; ")}`, mism);
  return true;
}

/**
 * Build the PassTypes.JobParams tuple for PassEscrow.postJob.
 * @param {any} terms validated terms
 * @param {{ controller: string, refundTo?: string, termsCID: string }} o
 */
export function toJobParams(terms, { controller, refundTo, termsCID }) {
  if (!controller) throw new TermsError("toJobParams: controller is required");
  if (!termsCID) throw new TermsError("toJobParams: termsCID is required");
  return {
    termsHash: termsHash(terms),
    termsCID,
    reward: BigInt(terms.reward),
    verifierFee: BigInt(terms.verifierFee),
    claimBond: BigInt(terms.claimBond),
    appealBond: BigInt(terms.appealBond),
    testsBond: BigInt(terms.testsBond),
    hiddenTestsHash: terms.hiddenTests?.hash ?? zeroHash,
    deadline: BigInt(terms.deadline),
    windows: {
      commit: terms.windows.commit,
      reveal: terms.windows.reveal,
      challenge: terms.windows.challenge,
      claim: terms.windows.claim,
    },
    controller: getAddress(controller),
    refundTo: getAddress(refundTo ?? controller),
  };
}

/** Total value postJob must carry: reward + testsBond + 3 * verifierFee. */
export function postJobValue(terms) {
  return BigInt(terms.reward) + BigInt(terms.testsBond) + 3n * BigInt(terms.verifierFee);
}

/** Parse pinned terms bytes, checking them against an expected termsHash. */
export function parseTermsBytes(bytes, expectedHash) {
  const h = keccak256(bytes);
  if (expectedHash && h.toLowerCase() !== String(expectedHash).toLowerCase())
    throw new TermsError(`terms bytes hash ${h} != expected ${expectedHash}`);
  const t = JSON.parse(new TextDecoder().decode(bytes));
  if (expectedHash && termsHash(t) !== h) throw new TermsError("pinned terms are not in canonical form");
  return t;
}

