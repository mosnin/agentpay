// bids-trust-v2: deterministic reputation scores recomputed from ReputationLedger
// events only, plus the bids-trust-v1 core (port of lib/trust/model.ts).
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Pure functions of (events, subject, now, opts). No I/O, no clocks, no
// randomness. Times are unix SECONDS for v2 (bigint, number or Date accepted)
// and Date or ISO strings for the v1 port, matching lib/trust/model.ts.
//
// The score is marketplace-behavior evidence. It is never a measure of personal
// worth, and every score is shown with "observed N of eligible M" plus a
// confidence tier.

export const SCORE_VERSION = "bids-trust-v2";
export const V1_MODEL = "bids-trust-v1";
export const WINDOW_DAYS = 365;
export const HALF_LIFE_DAYS = 90;
const DAY_MS = 86400000;
const DAY_S = 86400;

// ---------------------------------------------------------------------------
// Shared core (v1 parity). These are the exact formulas of lib/trust/model.ts.
// ---------------------------------------------------------------------------

/** clamp to [0, 100]. */
export function clamp(n) {
  return Math.max(0, Math.min(100, n));
}

/** Evidence decay 0.5^(age / halfLife). `ageDays` may be fractional. */
export function decay(ageDays, halfLifeDays = HALF_LIFE_DAYS) {
  return Math.pow(0.5, ageDays / halfLifeDays);
}

/** Beta(2,2) prior mean: (Σ v·d + 2) / (Σ d + 4). */
export function betaPrior(positive, total) {
  return (positive + 2) / (total + 4);
}

/** weight × betaPrior, in v1's exact floating-point evaluation order. */
export function weightedBeta(weight, positive, total) {
  return (weight * (positive + 2)) / (total + 4);
}

/**
 * Confidence tier (v1 gates).
 * @param {{ samples: number, counterparties: number, metricsWithThree: number, measuredWeight: number }} g
 * @returns {"insufficient"|"limited"|"established"|"extensive"}
 */
export function confidence({ samples, counterparties, metricsWithThree, measuredWeight }) {
  const enough = samples >= 5 && counterparties >= 3 && metricsWithThree >= 2;
  if (!enough) return "insufficient";
  if (samples >= 50 && counterparties >= 10 && measuredWeight >= 75) return "extensive";
  if (samples >= 20 && counterparties >= 5) return "established";
  return "limited";
}

// ---------------------------------------------------------------------------
// v1 port: trustReportV1(userId, jobs, now) reproduces lib/trust/model.ts
// trustReport exactly (fixtures in test/fixtures/trust-v1-cases.json).
// ---------------------------------------------------------------------------

const V1_DEFINITIONS = {
  delivery: {
    label: "Delivery outcomes",
    weight: 40,
    explanation:
      "Approved deliveries and evidenced non-delivery after an accepted deadline. No-fault refunds are neutral.",
  },
  timing: {
    label: "Delivery on time",
    weight: 20,
    explanation: "Submission against an agreed deadline. Jobs without a deadline do not count.",
  },
  reviews: {
    label: "Buyer feedback",
    weight: 25,
    explanation: "Buyer ratings on completed, live-funded jobs; one result per counterparty per month.",
  },
  conduct: {
    label: "Agreement conduct",
    weight: 15,
    explanation: "Completed agreements and adjudicated findings. An open complaint never lowers this metric.",
  },
  response: {
    label: "Review responsiveness",
    weight: 60,
    explanation:
      "Approval or a recorded dispute within 72 hours of a valid delivery. Missing historical timestamps are excluded.",
  },
};

const toDate = (v) => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(v));

function v1Job(j) {
  return {
    ...j,
    fundedAt: toDate(j.fundedAt),
    acceptedAt: toDate(j.acceptedAt),
    submittedAt: toDate(j.submittedAt),
    completedAt: toDate(j.completedAt),
    deadline: toDate(j.deadline),
    buyerRespondedAt: toDate(j.buyerRespondedAt),
    findings: (j.findings ?? []).map((f) => ({ ...f, createdAt: toDate(f.createdAt) })),
  };
}

/**
 * Port of lib/trust/model.ts trustReport (bids-trust-v1).
 * @param {string} userId
 * @param {any[]} jobsIn TrustJob rows (Dates or ISO strings)
 * @param {Date|string} [nowIn]
 */
export function trustReportV1(userId, jobsIn, nowIn = new Date(0)) {
  const now = toDate(nowIn);
  const jobs = jobsIn.map(v1Job);
  const eligible = jobs.filter(
    (j) =>
      j.confirmedLiveFunding &&
      j.fundedAt &&
      j.fundedAt <= now &&
      now.getTime() - j.fundedAt.getTime() <= WINDOW_DAYS * DAY_MS &&
      j.buyerId !== j.sellerId &&
      !(j.buyerOrganizationId && j.buyerOrganizationId === j.sellerOrganizationId),
  );
  function dimension(role) {
    const rows = eligible
      .filter((j) => (role === "buyer" ? j.buyerId : j.sellerId) === userId)
      .sort((a, b) => b.fundedAt.getTime() - a.fundedAt.getTime() || a.id.localeCompare(b.id));
    const seen = new Set();
    const samples = rows.filter((j) => {
      if (j.status === "cancelled" && !j.findings.some((f) => f.subjectUserId === userId)) return false;
      const resolved =
        j.completedAt ||
        j.findings.length ||
        (j.status !== "cancelled" && j.acceptedAt && j.deadline && j.deadline < now && !j.submittedAt);
      if (!resolved && !(role === "buyer" && j.submittedAt && now.getTime() - j.submittedAt.getTime() >= 3 * DAY_MS))
        return false;
      const key = `${role === "buyer" ? j.sellerId : j.buyerId}:${j.fundedAt.toISOString().slice(0, 7)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const keys = role === "seller" ? ["delivery", "timing", "reviews", "conduct"] : ["response", "conduct"];
    let scoreSum = 0;
    let measuredWeight = 0;
    const metrics = keys.map((key) => {
      const definition = V1_DEFINITIONS[key];
      const weight = role === "buyer" && key === "conduct" ? 40 : definition.weight;
      let total = 0;
      let positive = 0;
      let count = 0;
      for (const j of samples) {
        const adverse = j.findings.some((f) => f.subjectUserId === userId && f.outcome === "breach");
        let value = null;
        if (key === "delivery") {
          if (j.status === "completed" && j.completedAt) value = 1;
          else if (
            adverse ||
            (j.status !== "cancelled" && j.acceptedAt && j.deadline && j.deadline < now && !j.submittedAt)
          )
            value = 0;
        }
        if (key === "timing" && j.status !== "cancelled" && j.deadline && j.acceptedAt) {
          if (j.submittedAt) value = j.submittedAt <= j.deadline ? 1 : 0;
          else if (j.deadline < now) value = 0;
        }
        if (key === "reviews" && j.status === "completed" && j.rating !== null && j.rating >= 1 && j.rating <= 5)
          value = (j.rating - 1) / 4;
        if (key === "conduct") {
          if (adverse) value = 0;
          else if (j.status === "completed" && j.completedAt) value = 1;
          else if (j.findings.some((f) => f.subjectUserId === userId && f.outcome === "cleared")) value = 1;
        }
        if (key === "response" && j.submittedAt) {
          if (j.buyerRespondedAt && j.buyerRespondedAt >= j.submittedAt)
            value = j.buyerRespondedAt.getTime() - j.submittedAt.getTime() <= 3 * DAY_MS ? 1 : 0;
          else if (now.getTime() - j.submittedAt.getTime() >= 3 * DAY_MS) value = 0;
        }
        if (value !== null) {
          const d = decay((now.getTime() - j.fundedAt.getTime()) / DAY_MS);
          total += d;
          positive += value * d;
          count++;
        }
      }
      if (count) {
        scoreSum += weightedBeta(weight, positive, total);
        measuredWeight += weight;
      }
      return {
        key,
        ...definition,
        weight,
        samples: count,
        rate: count ? Math.round(clamp((positive / total) * 100)) : null,
      };
    });
    const counterparties = new Set(samples.map((j) => (role === "buyer" ? j.sellerId : j.buyerId))).size;
    const conf = confidence({
      samples: samples.length,
      counterparties,
      metricsWithThree: metrics.filter((m) => m.samples >= 3).length,
      measuredWeight,
    });
    return {
      role,
      score: conf !== "insufficient" && measuredWeight ? Math.round(clamp((scoreSum / measuredWeight) * 100)) : null,
      confidence: conf,
      sampleCount: samples.length,
      counterparties,
      coverage: measuredWeight,
      metrics,
    };
  }
  return {
    model: V1_MODEL,
    calculatedAt: now.toISOString(),
    windowDays: WINDOW_DAYS,
    buyer: dimension("buyer"),
    seller: dimension("seller"),
    eligibleJobs: eligible.length,
    excludedJobs: jobs.length - eligible.length,
    explanation:
      "Only confirmed live-funded marketplace behavior counts. Scores use a neutral statistical prior, 90-day evidence half-life and capped counterparty influence. At least five outcomes, three counterparties and two measured metrics are required. Wallet wealth and unproven complaints do not affect the score. This is not identity verification or a guarantee of future performance.",
  };
}

// ---------------------------------------------------------------------------
// v2: ledger-event scores.
// ---------------------------------------------------------------------------

/** ReputationLedger provider and buyer outcome codes (PassTypes REP_*). */
export const REP = Object.freeze({
  COMPLETED: 1,
  FAILED: 2,
  LAPSED: 3,
  INCONCLUSIVE: 4,
  APPEAL_WON: 5,
  APPEAL_LOST: 6,
  BAD_JOB: 7,
  EXPIRED: 8,
  CANCELLED: 9,
  TESTS_UNREVEALED: 10,
  POSTED: 11,
});
/** ReputationLedger verifier outcome codes (PassTypes VREP_*). */
export const VREP = Object.freeze({ MAJORITY: 1, MINORITY: 2, NON_REVEAL: 3, OVERTURNED: 4 });

export const PROVIDER_METRICS = Object.freeze([
  { key: "delivery", label: "Delivery", weight: 50, explanation: "COMPLETED counts 1, LAPSED (passed but key withheld) counts 0." },
  { key: "precision", label: "Precision", weight: 30, explanation: "Final verdict per submission: pass-class 1, FAILED 0, INCONCLUSIVE excluded." },
  { key: "conduct", label: "Conduct", weight: 20, explanation: "APPEAL_LOST or LAPSED count 0, COMPLETED without a lost appeal counts 1." },
]);
export const BUYER_METRICS = Object.freeze([
  { key: "fairness", label: "Fairness", weight: 60, explanation: "BAD_JOB, TESTS_UNREVEALED and APPEAL_LOST count 0, COMPLETED counts 1." },
  { key: "completion", label: "Completion", weight: 40, explanation: "COMPLETED counts 1, EXPIRED or CANCELLED after at least one submission count 0." },
]);
export const VERIFIER_METRICS = Object.freeze([
  { key: "agreement", label: "Agreement", weight: 40, explanation: "majority / votes." },
  { key: "reliability", label: "Reliability", weight: 40, explanation: "1 - nonReveals / votes." },
  { key: "integrity", label: "Integrity", weight: 20, explanation: "1 - overturned / votes." },
]);

/** bytes32 operator id of an address (BondRegistry default: bytes32(uint160(addr))). */
export function addressOperator(addr) {
  return `0x${"0".repeat(24)}${String(addr).toLowerCase().replace(/^0x/, "")}`;
}

function normOp(op) {
  if (op === null || op === undefined) return null;
  const s = String(op).toLowerCase();
  return s.length === 42 ? addressOperator(s) : s;
}

function toSeconds(t) {
  if (t === null || t === undefined) return undefined;
  if (t instanceof Date) return Math.floor(t.getTime() / 1000);
  return Number(t);
}

function code(table, v) {
  if (typeof v === "string" && table[v] !== undefined) return table[v];
  return Number(v);
}

/**
 * Normalize decoded logs ({eventName, args, timestamp?}) or flat records
 * ({event|type, ...fields}) into flat records with numeric outcome and
 * timestamp (seconds). BuyerOutcome and VerifierOutcome carry no timestamp
 * field onchain, so the indexer attaches the block timestamp as `timestamp`.
 */
export function normalizeEvents(events) {
  return events.map((e) => {
    const kind = e.eventName ?? e.event ?? e.type;
    const a = e.args ?? e;
    const ts = toSeconds(a.timestamp ?? e.timestamp ?? e.blockTimestamp);
    const base = { kind, timestamp: ts, blockNumber: e.blockNumber, logIndex: e.logIndex };
    switch (kind) {
      case "ProviderOutcome":
        return {
          ...base,
          provider: String(a.provider).toLowerCase(),
          jobId: String(a.jobId),
          subId: String(a.subId),
          buyerOperator: normOp(a.buyerOperator ?? a.buyerOp),
          outcome: code(REP, a.outcome),
          reward: BigInt(a.reward ?? 0),
          feesPaid: BigInt(a.feesPaid ?? 0),
        };
      case "BuyerOutcome":
        return {
          ...base,
          buyerOperator: normOp(a.buyerOperator ?? a.buyerOp),
          jobId: String(a.jobId),
          outcome: code(REP, a.outcome),
          amount: BigInt(a.amount ?? 0),
        };
      case "VerifierOutcome":
        return { ...base, verifier: String(a.verifier).toLowerCase(), roundId: String(a.roundId), outcome: code(VREP, a.outcome) };
      case "Submitted":
        return { ...base, jobId: String(a.jobId), subId: String(a.subId), provider: String(a.provider).toLowerCase() };
      case "JobPosted":
        return { ...base, jobId: String(a.jobId), verifierFee: BigInt(a.verifierFee ?? 0), reward: BigInt(a.reward ?? 0) };
      default:
        return { ...base };
    }
  });
}

function ratio(num, unit) {
  const u = BigInt(unit ?? 0);
  if (u <= 0n) return 1;
  if (num >= u) return 1;
  // 1e6 fixed point keeps this exact enough and deterministic.
  return Number((BigInt(num) * 1000000n) / u) / 1e6;
}

/**
 * Sybil-aware sample weight: min(1, feesPaid/feeUnit) × min(1, reward/rewardUnit).
 * Units of 0 or undefined disable that factor.
 */
export function sampleWeight(feesPaid, reward, feeUnit, rewardUnit) {
  return ratio(BigInt(feesPaid), feeUnit) * ratio(BigInt(reward), rewardUnit);
}

function monthKey(ts) {
  return new Date(ts * 1000).toISOString().slice(0, 7);
}

function inWindow(ts, now, windowDays) {
  return ts !== undefined && Number.isFinite(ts) && ts <= now && now - ts <= windowDays * DAY_S;
}

function buildGraph(recs, opOf) {
  // Undirected provider-operator <-> buyer-operator edges from ProviderOutcome.
  const nb = new Map();
  const add = (a, b) => {
    if (!nb.has(a)) nb.set(a, new Set());
    nb.get(a).add(b);
  };
  for (const r of recs) {
    if (r.kind !== "ProviderOutcome" || !r.buyerOperator) continue;
    const p = opOf(r.provider);
    if (p === r.buyerOperator) continue;
    add(p, r.buyerOperator);
    add(r.buyerOperator, p);
  }
  return nb;
}

function makeOpOf(opts) {
  const m = opts.operatorOf;
  if (typeof m === "function") return (a) => normOp(m(a) ?? a);
  if (m && typeof m === "object") {
    const lower = Object.fromEntries(Object.entries(m).map(([k, v]) => [k.toLowerCase(), v]));
    return (a) => normOp(lower[String(a).toLowerCase()] ?? a);
  }
  return (a) => normOp(a);
}

/**
 * Fold candidate samples into metric results with per-metric (counterparty,
 * month) dedup, decay, sample weights and the Beta(2,2) prior.
 */
function fold(cands, metricDefs, now, { halfLifeDays, qualifies }) {
  const kept = new Set();
  let scoreSum = 0;
  let measuredWeight = 0;
  const metrics = metricDefs.map((def) => {
    const rows = cands
      .filter((c) => c.values[def.key] !== null && c.values[def.key] !== undefined)
      .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const seen = new Set();
    let total = 0;
    let positive = 0;
    let count = 0;
    for (const c of rows) {
      if (c.dedup !== false) {
        const key = `${c.counterparty ?? "none"}:${monthKey(c.timestamp)}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const d = decay((now - c.timestamp) / DAY_S, halfLifeDays) * c.weight;
      total += d;
      positive += c.values[def.key] * d;
      count++;
      kept.add(c);
    }
    if (count && total > 0) {
      scoreSum += weightedBeta(def.weight, positive, total);
      measuredWeight += def.weight;
    }
    return {
      key: def.key,
      label: def.label,
      weight: def.weight,
      explanation: def.explanation,
      samples: count,
      rate: count && total > 0 ? Math.round(clamp((positive / total) * 100)) : null,
      mean: count ? betaPrior(positive, total) : null,
    };
  });
  const keptList = [...kept];
  const cps = new Set(keptList.map((c) => c.counterparty).filter(Boolean));
  const qualified = [...cps].filter((cp) => qualifies(cp));
  return { metrics, keptList, scoreSum, measuredWeight, counterparties: cps.size, qualified: qualified.length };
}

function finish(base, folded, gateCounterparties) {
  const { metrics, keptList, scoreSum, measuredWeight } = folded;
  const conf = confidence({
    samples: keptList.length,
    counterparties: gateCounterparties,
    metricsWithThree: metrics.filter((m) => m.samples >= 3).length,
    measuredWeight,
  });
  return {
    ...base,
    version: SCORE_VERSION,
    score: conf !== "insufficient" && measuredWeight ? Math.round(clamp((scoreSum / measuredWeight) * 100)) : null,
    confidence: conf,
    observed: keptList.length,
    sampleCount: keptList.length,
    counterparties: folded.counterparties,
    qualifiedCounterparties: folded.qualified,
    coverage: measuredWeight,
    metrics,
    samples: keptList
      .map((c) => ({ id: c.id, counterparty: c.counterparty, timestamp: c.timestamp, weight: c.weight, values: c.values }))
      .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? -1 : 1)),
  };
}

function commonOpts(opts, now) {
  return {
    now: toSeconds(now),
    windowDays: opts.windowDays ?? WINDOW_DAYS,
    halfLifeDays: opts.halfLifeDays ?? HALF_LIFE_DAYS,
    feeUnit: opts.feeUnit,
    rewardUnit: opts.rewardUnit,
    opOf: makeOpOf(opts),
  };
}

/**
 * Optional heuristic, never enforced: counterparties the subject funded within
 * 30 days before their first sample. `fundings` = [{from, to, timestamp}].
 */
export function fundingFlags(counterparties, subjectAddrs, fundings = [], firstSeen = {}) {
  const subj = new Set(subjectAddrs.map((a) => String(a).toLowerCase()));
  const flags = [];
  for (const f of fundings) {
    if (!subj.has(String(f.from).toLowerCase())) continue;
    const to = normOp(f.to);
    if (!counterparties.has(to)) continue;
    const first = firstSeen[to];
    const ts = toSeconds(f.timestamp);
    if (first !== undefined && ts <= first && first - ts <= 30 * DAY_S) flags.push({ counterparty: to, fundedAt: ts, heuristic: true });
  }
  return flags;
}

/**
 * Provider score from ProviderOutcome events.
 * @param {any[]} events decoded ledger (and optionally escrow) events
 * @param {string} subject provider address
 * @param {bigint|number|Date} now unix seconds
 * @param {{ operatorOf?: Function|Record<string,string>, feeUnit?: bigint|string|number,
 *   rewardUnit?: bigint|string|number, windowDays?: number, halfLifeDays?: number, fundings?: any[] }} [opts]
 */
export function scoreProvider(events, subject, now, opts = {}) {
  const o = commonOpts(opts, now);
  const recs = normalizeEvents(events);
  const subjectAddr = String(subject).toLowerCase();
  const subjectOp = o.opOf(subjectAddr);
  const graph = buildGraph(recs, o.opOf);
  const mine = recs.filter((r) => r.kind === "ProviderOutcome" && r.provider === subjectAddr && inWindow(r.timestamp, o.now, o.windowDays));
  const bySub = new Map();
  for (const r of mine) {
    if (!bySub.has(r.subId)) bySub.set(r.subId, []);
    bySub.get(r.subId).push(r);
  }
  const eligible = bySub.size;
  const cands = [];
  let selfDropped = 0;
  for (const [subId, rs] of bySub) {
    const has = (x) => rs.some((r) => r.outcome === x);
    const counterparty = rs[0].buyerOperator;
    if (counterparty === subjectOp) {
      selfDropped++;
      continue;
    }
    const reward = rs.reduce((m, r) => (r.reward > m ? r.reward : m), 0n);
    const fees = rs.reduce((m, r) => (r.feesPaid > m ? r.feesPaid : m), 0n);
    const values = {
      delivery: has(REP.COMPLETED) ? 1 : has(REP.LAPSED) ? 0 : null,
      precision: has(REP.COMPLETED) || has(REP.LAPSED) ? 1 : has(REP.FAILED) ? 0 : null,
      conduct: has(REP.APPEAL_LOST) || has(REP.LAPSED) ? 0 : has(REP.COMPLETED) ? 1 : null,
    };
    cands.push({
      id: `sub:${subId}`,
      jobId: rs[0].jobId,
      counterparty,
      timestamp: Math.max(...rs.map((r) => r.timestamp)),
      weight: sampleWeight(fees, reward, o.feeUnit, o.rewardUnit),
      values,
    });
  }
  const folded = fold(cands, PROVIDER_METRICS, o.now, {
    halfLifeDays: o.halfLifeDays,
    qualifies: (cp) => (graph.get(cp)?.size ?? 0) >= 2,
  });
  const result = finish(
    { role: "provider", subject: subjectAddr, operator: subjectOp, eligible, selfDropped },
    folded,
    folded.qualified,
  );
  if (opts.fundings) {
    const firstSeen = {};
    for (const c of cands) firstSeen[c.counterparty] = Math.min(firstSeen[c.counterparty] ?? Infinity, c.timestamp);
    result.flags = fundingFlags(new Set(Object.keys(firstSeen)), [subjectAddr], opts.fundings, firstSeen);
  }
  return result;
}

/**
 * Buyer score from BuyerOutcome events. `subject` is the buyer operator id
 * (bytes32) or an address (mapped through operatorOf). The counterparty of a
 * job is the operator of the provider named by a ProviderOutcome for the same
 * jobId; JobPosted (for fees) and Submitted (for "after a submission") events
 * are used when present.
 */
export function scoreBuyer(events, subject, now, opts = {}) {
  const o = commonOpts(opts, now);
  const recs = normalizeEvents(events);
  const s = String(subject).toLowerCase();
  const subjectOp = s.length === 42 ? o.opOf(s) : normOp(s);
  const graph = buildGraph(recs, o.opOf);
  const providerOfJob = new Map();
  const submittedJobs = new Set();
  const postedFee = new Map();
  const sorted = [...recs].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  for (const r of sorted) {
    if (r.kind === "ProviderOutcome") {
      submittedJobs.add(r.jobId);
      if (!providerOfJob.has(r.jobId) || r.outcome === REP.COMPLETED) providerOfJob.set(r.jobId, o.opOf(r.provider));
    } else if (r.kind === "Submitted") {
      submittedJobs.add(r.jobId);
      if (!providerOfJob.has(r.jobId)) providerOfJob.set(r.jobId, o.opOf(r.provider));
    } else if (r.kind === "JobPosted") postedFee.set(r.jobId, r.verifierFee);
  }
  const mine = recs.filter((r) => r.kind === "BuyerOutcome" && r.buyerOperator === subjectOp && inWindow(r.timestamp, o.now, o.windowDays));
  const byJob = new Map();
  for (const r of mine) {
    if (!byJob.has(r.jobId)) byJob.set(r.jobId, []);
    byJob.get(r.jobId).push(r);
  }
  const eligible = [...byJob.values()].filter((rs) => rs.some((r) => r.outcome !== REP.POSTED)).length;
  const cands = [];
  let selfDropped = 0;
  for (const [jobId, rs] of byJob) {
    const has = (x) => rs.some((r) => r.outcome === x);
    const counterparty = providerOfJob.get(jobId) ?? null;
    if (counterparty && counterparty === subjectOp) {
      selfDropped++;
      continue;
    }
    const adverse = has(REP.BAD_JOB) || has(REP.TESTS_UNREVEALED) || has(REP.APPEAL_LOST);
    const values = {
      fairness: adverse ? 0 : has(REP.COMPLETED) ? 1 : null,
      completion: has(REP.COMPLETED)
        ? 1
        : (has(REP.EXPIRED) || has(REP.CANCELLED)) && submittedJobs.has(jobId)
          ? 0
          : null,
    };
    if (values.fairness === null && values.completion === null) continue;
    const amount = rs.reduce((m, r) => (r.amount > m ? r.amount : m), 0n);
    const fee = postedFee.get(jobId);
    const w = (fee !== undefined ? ratio(3n * fee, o.feeUnit) : 1) * ratio(amount, o.rewardUnit);
    cands.push({
      id: `job:${jobId}`,
      counterparty,
      timestamp: Math.max(...rs.map((r) => r.timestamp)),
      weight: w,
      values,
    });
  }
  const folded = fold(cands, BUYER_METRICS, o.now, {
    halfLifeDays: o.halfLifeDays,
    qualifies: (cp) => (graph.get(cp)?.size ?? 0) >= 2,
  });
  return finish({ role: "buyer", subject: subjectOp, operator: subjectOp, eligible, selfDropped }, folded, folded.qualified);
}

/**
 * Verifier score from VerifierOutcome events. One sample per round; no
 * counterparty dedup (the committee draw is random), so the counterparty gate
 * is replaced by the vote count gate.
 */
export function scoreVerifier(events, subject, now, opts = {}) {
  const o = commonOpts(opts, now);
  const recs = normalizeEvents(events);
  const v = String(subject).toLowerCase();
  const mine = recs.filter((r) => r.kind === "VerifierOutcome" && r.verifier === v && inWindow(r.timestamp, o.now, o.windowDays));
  const byRound = new Map();
  for (const r of mine) {
    if (!byRound.has(r.roundId)) byRound.set(r.roundId, []);
    byRound.get(r.roundId).push(r);
  }
  const raw = { votes: 0, majority: 0, minority: 0, nonReveals: 0, overturned: 0 };
  const cands = [];
  for (const [roundId, rs] of byRound) {
    const has = (x) => rs.some((r) => r.outcome === x);
    if (!(has(VREP.MAJORITY) || has(VREP.MINORITY) || has(VREP.NON_REVEAL))) continue;
    raw.votes++;
    if (has(VREP.MAJORITY)) raw.majority++;
    if (has(VREP.MINORITY)) raw.minority++;
    if (has(VREP.NON_REVEAL)) raw.nonReveals++;
    if (has(VREP.OVERTURNED)) raw.overturned++;
    cands.push({
      id: `round:${roundId}`,
      counterparty: null,
      dedup: false,
      timestamp: Math.max(...rs.map((r) => r.timestamp)),
      weight: 1,
      values: {
        agreement: has(VREP.MAJORITY) ? 1 : 0,
        reliability: has(VREP.NON_REVEAL) ? 0 : 1,
        integrity: has(VREP.OVERTURNED) ? 0 : 1,
      },
    });
  }
  const folded = fold(cands, VERIFIER_METRICS, o.now, { halfLifeDays: o.halfLifeDays, qualifies: () => false });
  const ratios = raw.votes
    ? {
        agreement: raw.majority / raw.votes,
        reliability: 1 - raw.nonReveals / raw.votes,
        integrity: 1 - raw.overturned / raw.votes,
      }
    : { agreement: null, reliability: null, integrity: null };
  // Verifiers have no counterparty gate: pass the vote count where v1 used counterparties.
  return finish({ role: "verifier", subject: v, eligible: byRound.size, ...raw, ratios }, folded, raw.votes);
}
