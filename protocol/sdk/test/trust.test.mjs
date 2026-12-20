// trust.mjs: v1 parity with lib/trust/model.ts and the bids-trust-v2 rules.
// UNAUDITED. TESTNET ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  REP,
  SCORE_VERSION,
  VREP,
  addressOperator,
  betaPrior,
  confidence,
  decay,
  sampleWeight,
  scoreBuyer,
  scoreProvider,
  scoreVerifier,
  trustReportV1,
} from "../trust.mjs";

const fixtures = JSON.parse(fs.readFileSync(new URL("./fixtures/trust-v1-cases.json", import.meta.url), "utf8"));

test("(a) v1 parity: every fixture reproduces lib/trust/model.ts exactly", () => {
  assert.equal(fixtures.model, "bids-trust-v1");
  assert.ok(fixtures.cases.length >= 40);
  let scored = 0;
  for (const c of fixtures.cases) {
    const got = JSON.parse(JSON.stringify(trustReportV1(c.userId, c.jobs, c.now)));
    for (const role of ["buyer", "seller"]) {
      assert.equal(got[role].score, c.expected[role].score, `${c.name}: ${role} score`);
      assert.equal(got[role].confidence, c.expected[role].confidence, `${c.name}: ${role} confidence`);
      if (c.expected[role].score !== null) scored++;
    }
    assert.deepEqual(got, c.expected, c.name);
  }
  assert.ok(scored >= 20, "fixtures exercise real scores");
});

test("v1 core helpers", () => {
  assert.equal(SCORE_VERSION, "bids-trust-v2");
  assert.equal(betaPrior(0, 0), 0.5);
  assert.equal(decay(90), 0.5);
  assert.equal(decay(0), 1);
  assert.equal(confidence({ samples: 4, counterparties: 9, metricsWithThree: 3, measuredWeight: 100 }), "insufficient");
  assert.equal(confidence({ samples: 5, counterparties: 3, metricsWithThree: 2, measuredWeight: 100 }), "limited");
  assert.equal(confidence({ samples: 20, counterparties: 5, metricsWithThree: 2, measuredWeight: 100 }), "established");
  assert.equal(confidence({ samples: 50, counterparties: 10, metricsWithThree: 2, measuredWeight: 75 }), "extensive");
  assert.equal(confidence({ samples: 50, counterparties: 10, metricsWithThree: 2, measuredWeight: 70 }), "established");
});

// ---------------------------------------------------------------------------
// v2 helpers
// ---------------------------------------------------------------------------
const DAY = 86400;
const NOW = Date.UTC(2026, 8, 30) / 1000; // 2026-09-30
const PROVIDER = "0x00000000000000000000000000000000000000aa";
const UNIT = { feeUnit: 100n, rewardUnit: 1000n };
const buyer = (i) => `0x${(0xb000 + i).toString(16).padStart(64, "0")}`;
let sub = 0;

/** ProviderOutcome as decoded from the ledger. */
function po({ provider = PROVIDER, buyerOp, outcome = REP.COMPLETED, ts, reward = 1000n, fees = 300n, subId, jobId }) {
  const s = subId ?? ++sub;
  return {
    eventName: "ProviderOutcome",
    args: { provider, jobId: BigInt(jobId ?? s), subId: BigInt(s), buyerOperator: buyerOp, outcome, reward, feesPaid: fees, timestamp: BigInt(ts) },
  };
}

/** Make every buyer operator in `ops` "qualified" (≥2 distinct counterparties) via filler providers. */
function qualify(ops, ts = NOW - 300 * DAY) {
  return ops.flatMap((op, i) => [
    po({ provider: `0x${(0xf000 + i).toString(16).padStart(40, "0")}`, buyerOp: op, ts }),
  ]);
}

function monthTs(m, day = 10) {
  return Date.UTC(2026, 8 - m, day) / 1000; // m months before September 2026
}

test("(b) gates: 4 samples -> insufficient; 5 samples with 2 counterparties -> insufficient; 5 with 3 -> scored", () => {
  const ops = [buyer(1), buyer(2), buyer(3), buyer(4), buyer(5)];
  const filler = qualify(ops);
  const four = ops.slice(0, 4).map((op, i) => po({ buyerOp: op, ts: monthTs(i) }));
  const r4 = scoreProvider([...four, ...filler], PROVIDER, NOW, UNIT);
  assert.equal(r4.sampleCount, 4);
  assert.equal(r4.confidence, "insufficient");
  assert.equal(r4.score, null);

  // 5 samples but only 2 counterparties (different months, so dedup keeps all 5).
  const twoCps = [0, 1, 2, 3, 4].map((m) => po({ buyerOp: ops[m % 2], ts: monthTs(m) }));
  const r2 = scoreProvider([...twoCps, ...filler], PROVIDER, NOW, UNIT);
  assert.equal(r2.sampleCount, 5);
  assert.equal(r2.counterparties, 2);
  assert.equal(r2.confidence, "insufficient");
  assert.equal(r2.score, null);

  const threeCps = [0, 1, 2, 3, 4].map((m) => po({ buyerOp: ops[m % 3], ts: monthTs(m) }));
  const r3 = scoreProvider([...threeCps, ...filler], PROVIDER, NOW, UNIT);
  assert.equal(r3.qualifiedCounterparties, 3);
  assert.equal(r3.confidence, "limited");
  assert.ok(r3.score > 50 && r3.score < 100, `score ${r3.score}`);

  // One-hop rule: counterparties that only ever traded with the subject do not count.
  const r3u = scoreProvider(threeCps, PROVIDER, NOW, UNIT);
  assert.equal(r3u.counterparties, 3);
  assert.equal(r3u.qualifiedCounterparties, 0);
  assert.equal(r3u.confidence, "insufficient");
});

test("(c) one sample per (counterparty operator, calendar month) per metric", () => {
  const op = buyer(9);
  const sameMonth = [1, 5, 9, 20].map((d) => po({ buyerOp: op, ts: Date.UTC(2026, 7, d) / 1000 }));
  const nextMonth = po({ buyerOp: op, ts: Date.UTC(2026, 8, 2) / 1000 });
  const r = scoreProvider([...sameMonth, nextMonth], PROVIDER, NOW, UNIT);
  assert.equal(r.eligible, 5);
  assert.equal(r.sampleCount, 2);
  const delivery = r.metrics.find((m) => m.key === "delivery");
  assert.equal(delivery.samples, 2);
  // The newest sample of the month is the one kept.
  assert.ok(r.samples.some((s) => s.timestamp === Date.UTC(2026, 7, 20) / 1000));
  assert.ok(!r.samples.some((s) => s.timestamp === Date.UTC(2026, 7, 1) / 1000));
  // A different counterparty in the same month is a separate sample.
  const r2 = scoreProvider([...sameMonth, po({ buyerOp: buyer(10), ts: Date.UTC(2026, 7, 3) / 1000 })], PROVIDER, NOW, UNIT);
  assert.equal(r2.sampleCount, 2);
});

test("(d) samples whose counterparty operator equals the subject's operator are dropped", () => {
  const selfOp = addressOperator(PROVIDER);
  const ev = [po({ buyerOp: selfOp, ts: monthTs(0) }), po({ buyerOp: selfOp, ts: monthTs(1) }), po({ buyerOp: buyer(1), ts: monthTs(2) })];
  const r = scoreProvider(ev, PROVIDER, NOW, UNIT);
  assert.equal(r.eligible, 3);
  assert.equal(r.selfDropped, 2);
  assert.equal(r.sampleCount, 1);
  // Linked identities: the provider's operator is its Relay owner, and the buyer is that owner.
  const owner = "0x00000000000000000000000000000000000000cc";
  const linked = [po({ buyerOp: addressOperator(owner), ts: monthTs(0) })];
  assert.equal(scoreProvider(linked, PROVIDER, NOW, { ...UNIT, operatorOf: { [PROVIDER]: addressOperator(owner) } }).sampleCount, 0);
  assert.equal(scoreProvider(linked, PROVIDER, NOW, UNIT).sampleCount, 1);
});

test("(e) fee and reward weighting: feesPaid = 0.1 * feeUnit gives weight 0.1", () => {
  assert.equal(sampleWeight(10n, 1000n, 100n, 1000n), 0.1);
  assert.equal(sampleWeight(500n, 5000n, 100n, 1000n), 1);
  assert.equal(sampleWeight(50n, 250n, 100n, 1000n), 0.5 * 0.25);
  const r = scoreProvider([po({ buyerOp: buyer(1), ts: NOW - DAY, fees: 10n, reward: 1000n })], PROVIDER, NOW, UNIT);
  assert.equal(r.samples[0].weight, 0.1);
  // Weighted evidence moves the Beta prior less: one cheap failure vs one full-price failure.
  const cheap = scoreProvider([po({ buyerOp: buyer(1), ts: NOW, outcome: REP.LAPSED, fees: 10n })], PROVIDER, NOW, UNIT);
  const full = scoreProvider([po({ buyerOp: buyer(1), ts: NOW, outcome: REP.LAPSED, fees: 100n })], PROVIDER, NOW, UNIT);
  const mean = (x) => x.metrics.find((m) => m.key === "delivery").mean;
  assert.ok(Math.abs(mean(cheap) - 2 / 4.1) < 1e-12);
  assert.ok(Math.abs(mean(full) - 2 / 5) < 1e-12);
});

test("(f) observed versus eligible counts", () => {
  const ev = [
    po({ buyerOp: buyer(1), ts: monthTs(0, 3) }),
    po({ buyerOp: buyer(1), ts: monthTs(0, 4) }), // same month: deduped
    po({ buyerOp: addressOperator(PROVIDER), ts: monthTs(1) }), // self: dropped
    po({ buyerOp: buyer(2), ts: monthTs(2), outcome: REP.INCONCLUSIVE }), // no metric value
    po({ buyerOp: buyer(3), ts: monthTs(3), outcome: REP.FAILED }),
    po({ buyerOp: buyer(4), ts: NOW - 400 * DAY }), // outside the 365 day window
    po({ buyerOp: buyer(5), ts: NOW + DAY }), // in the future
  ];
  const r = scoreProvider(ev, PROVIDER, NOW, UNIT);
  assert.equal(r.eligible, 5);
  assert.equal(r.observed, 2);
  assert.equal(r.sampleCount, r.observed);
});

test("provider metric definitions: delivery, precision, conduct", () => {
  const ops = [1, 2, 3, 4, 5, 6].map(buyer);
  const ev = [
    po({ buyerOp: ops[0], ts: monthTs(0), outcome: REP.COMPLETED }),
    po({ buyerOp: ops[1], ts: monthTs(0), outcome: REP.LAPSED }),
    po({ buyerOp: ops[2], ts: monthTs(0), outcome: REP.FAILED }),
    po({ buyerOp: ops[3], ts: monthTs(0), outcome: REP.INCONCLUSIVE }),
    po({ buyerOp: ops[4], ts: monthTs(0), outcome: REP.APPEAL_LOST, subId: 900 }),
    po({ buyerOp: ops[4], ts: monthTs(0), outcome: REP.FAILED, subId: 900 }),
    po({ buyerOp: ops[5], ts: monthTs(0), outcome: REP.APPEAL_WON, subId: 901 }),
    po({ buyerOp: ops[5], ts: monthTs(0), outcome: REP.COMPLETED, subId: 901 }),
  ];
  const r = scoreProvider(ev, PROVIDER, NOW, UNIT);
  const m = Object.fromEntries(r.metrics.map((x) => [x.key, x]));
  assert.deepEqual([m.delivery.samples, m.delivery.rate], [3, 67]); // 2 completed, 1 lapsed
  assert.deepEqual([m.precision.samples, m.precision.rate], [5, 60]); // 3 pass-class of 5 final verdicts
  assert.deepEqual([m.conduct.samples, m.conduct.rate], [4, 50]); // lapsed and appeal-lost are 0
  assert.deepEqual(r.metrics.map((x) => x.weight), [50, 30, 20]);
});

test("buyer score: fairness and completion, counterparty from the job's provider", () => {
  const prov = (i) => `0x${(0xd00 + i).toString(16).padStart(40, "0")}`;
  const B = buyer(77);
  const ev = [];
  const outcomes = [REP.COMPLETED, REP.COMPLETED, REP.COMPLETED, REP.BAD_JOB, REP.COMPLETED, REP.EXPIRED];
  outcomes.forEach((o, i) => {
    const jobId = 5000 + i;
    const ts = monthTs(0); // one timestamp so every sample decays equally
    if (o !== REP.BAD_JOB) ev.push(po({ provider: prov(i), buyerOp: B, ts, jobId, outcome: o === REP.EXPIRED ? REP.FAILED : REP.COMPLETED }));
    ev.push({ eventName: "BuyerOutcome", args: { buyerOperator: B, jobId: BigInt(jobId), outcome: o, amount: 1000n }, timestamp: ts });
    // make each provider qualified (two buyers)
    ev.push(po({ provider: prov(i), buyerOp: buyer(200 + i), ts: monthTs(11) }));
  });
  const r = scoreBuyer(ev, B, NOW, UNIT);
  const m = Object.fromEntries(r.metrics.map((x) => [x.key, x]));
  assert.equal(m.fairness.samples, 5); // 4 completed + BAD_JOB; the expired job has no fairness value
  assert.equal(m.fairness.rate, 80);
  assert.equal(m.completion.samples, 5); // 4 completed + expired after a submission; BAD_JOB has none
  assert.equal(m.completion.rate, 80);
  assert.equal(r.qualifiedCounterparties, 5);
  assert.equal(r.confidence, "limited");
  assert.ok(r.score > 50 && r.score < 100);
  // EXPIRED without any submission is neutral for completion.
  const lone = scoreBuyer([{ eventName: "BuyerOutcome", args: { buyerOperator: B, jobId: 1n, outcome: REP.EXPIRED, amount: 5n }, timestamp: NOW }], B, NOW, UNIT);
  assert.equal(lone.observed, 0);
});

test("verifier score: agreement, reliability, integrity", () => {
  const V = "0x00000000000000000000000000000000000000ee";
  const vo = (roundId, outcome, ts) => ({ eventName: "VerifierOutcome", args: { verifier: V, roundId: BigInt(roundId), outcome }, timestamp: ts });
  const ev = [
    ...[1, 2, 3, 4, 5, 6, 7].map((r) => vo(r, VREP.MAJORITY, NOW - r * DAY)),
    vo(8, VREP.MINORITY, NOW - 8 * DAY),
    vo(9, VREP.NON_REVEAL, NOW - 9 * DAY),
    vo(1, VREP.OVERTURNED, NOW - DAY),
  ];
  const r = scoreVerifier(ev, V, NOW);
  assert.equal(r.votes, 9);
  assert.equal(r.ratios.agreement, 7 / 9);
  assert.equal(r.ratios.reliability, 1 - 1 / 9);
  assert.equal(r.ratios.integrity, 1 - 1 / 9);
  assert.equal(r.confidence, "limited");
  assert.ok(r.score > 50 && r.score < 100);
  assert.equal(scoreVerifier(ev.slice(0, 4), V, NOW).confidence, "insufficient");
});

test("scores are pure: same input, same output, input untouched", () => {
  const ev = [po({ buyerOp: buyer(1), ts: NOW - DAY })];
  const before = JSON.stringify(ev, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.deepEqual(scoreProvider(ev, PROVIDER, NOW, UNIT), scoreProvider(ev, PROVIDER, BigInt(NOW), UNIT));
  assert.equal(JSON.stringify(ev, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), before);
});
