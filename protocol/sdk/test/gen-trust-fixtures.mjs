// Generates test/fixtures/trust-v1-cases.json: inputs plus the outputs of the
// REAL lib/trust/model.ts (bids-trust-v1), run through tsx. The SDK's
// trustReportV1 port must reproduce every expected report exactly.
//
//   node protocol/sdk/test/gen-trust-fixtures.mjs
//
// The script re-executes itself under node_modules/.bin/tsx so it can import
// the TypeScript model directly. Inputs are deterministic (seeded PRNG), so
// re-running it produces the same file.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const OUT = path.join(here, "fixtures/trust-v1-cases.json");

if (!process.env.PASSPAY_TRUST_GEN_TSX) {
  const tsx = path.join(repoRoot, "node_modules/.bin/tsx");
  if (!fs.existsSync(tsx)) {
    console.error("gen-trust-fixtures: node_modules/.bin/tsx not found");
    process.exit(2);
  }
  const r = spawnSync(tsx, [fileURLToPath(import.meta.url)], {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, PASSPAY_TRUST_GEN_TSX: "1" },
  });
  process.exit(r.status ?? 1);
}

const { trustReport, TRUST_MODEL } = await import(pathToFileURL(path.join(repoRoot, "lib/trust/model.ts")).href);

const DAY = 86400000;
const NOW = "2026-09-06T12:00:00.000Z";

// Same shape as lib/__tests__/trust-model.test.ts job().
function job(i, patch = {}) {
  return {
    id: `job${i}`,
    buyerId: `buyer${i}`,
    sellerId: "seller",
    buyerOrganizationId: null,
    sellerOrganizationId: null,
    confirmedLiveFunding: true,
    status: "completed",
    fundedAt: "2026-09-01T00:00:00.000Z",
    acceptedAt: "2026-09-01T00:00:00.000Z",
    submittedAt: "2026-09-02T00:00:00.000Z",
    completedAt: "2026-09-03T00:00:00.000Z",
    deadline: "2026-09-04T00:00:00.000Z",
    buyerRespondedAt: "2026-09-03T00:00:00.000Z",
    rating: 5,
    findings: [],
    ...patch,
  };
}
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));

// mulberry32: tiny deterministic PRNG.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCase(seed) {
  const r = prng(seed);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const now = Date.parse(NOW);
  const users = ["alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi", "ivan", "judy", "mallory", "trent"];
  const subject = pick(users);
  const n = 5 + Math.floor(r() * 40);
  const iso = (ms) => new Date(Math.round(ms / 1000) * 1000).toISOString();
  const maybe = (p, v) => (r() < p ? v : null);
  const jobs = range(n, (i) => {
    const asSeller = r() < 0.6;
    const other = pick(users.filter((u) => u !== subject));
    const funded = now - r() * 420 * DAY + (r() < 0.03 ? 5 * DAY : 0);
    const accepted = maybe(0.85, funded + r() * 2 * DAY);
    const submitted = accepted !== null ? maybe(0.8, accepted + r() * 10 * DAY) : null;
    const deadline = maybe(0.75, funded + (1 + r() * 14) * DAY);
    const status = pick(["completed", "completed", "completed", "cancelled", "funded", "submitted", "disputed"]);
    const completed = status === "completed" ? maybe(0.95, (submitted ?? funded) + r() * 3 * DAY) : null;
    const responded = submitted !== null ? maybe(0.7, submitted + r() * 6 * DAY) : null;
    const findings = [];
    if (r() < 0.12) findings.push({ subjectUserId: r() < 0.7 ? subject : other, outcome: pick(["breach", "cleared"]), createdAt: iso(now) });
    const org = r() < 0.05 ? "org1" : null;
    return {
      id: `j${seed}-${String(i).padStart(3, "0")}`,
      buyerId: asSeller ? other : r() < 0.02 ? subject : subject,
      sellerId: asSeller ? (r() < 0.02 ? other : subject) : other,
      buyerOrganizationId: org,
      sellerOrganizationId: org && r() < 0.5 ? org : null,
      confirmedLiveFunding: r() < 0.92,
      status,
      fundedAt: iso(funded),
      acceptedAt: accepted === null ? null : iso(accepted),
      submittedAt: submitted === null ? null : iso(submitted),
      completedAt: completed === null ? null : iso(completed),
      deadline: deadline === null ? null : iso(deadline),
      buyerRespondedAt: responded === null ? null : iso(responded),
      rating: status === "completed" && r() < 0.8 ? pick([1, 2, 3, 4, 5, 5, 5]) : r() < 0.05 ? 0 : null,
      findings,
    };
  });
  return { name: `random seed ${seed}`, userId: subject, now: NOW, jobs };
}

// Scenarios ported from lib/__tests__/trust-model.test.ts, then seeded random cases.
const cases = [
  { name: "new user has no score", userId: "new", now: NOW, jobs: [] },
  {
    name: "excludes test funding, self trades, same organization and old history",
    userId: "seller",
    now: NOW,
    jobs: [
      job(1, { confirmedLiveFunding: false }),
      job(2, { buyerId: "seller" }),
      job(3, { buyerOrganizationId: "org", sellerOrganizationId: "org" }),
      job(4, { fundedAt: "2024-01-01T00:00:00.000Z" }),
    ],
  },
  { name: "limits repeated counterparty influence", userId: "seller", now: NOW, jobs: range(50, (i) => job(i, { buyerId: "same" })) },
  { name: "five good jobs: limited, below 100", userId: "seller", now: NOW, jobs: range(5, (i) => job(i)) },
  {
    name: "missing deadlines and timestamps remain unknown",
    userId: "seller",
    now: NOW,
    jobs: range(5, (i) => job(i, { deadline: null, submittedAt: null })),
  },
  {
    name: "adjudicated breach lowers conduct",
    userId: "seller",
    now: NOW,
    jobs: range(5, (i) => job(i, i === 0 ? { findings: [{ subjectUserId: "seller", outcome: "breach", createdAt: NOW }] } : {})),
  },
  {
    name: "cleared finding does not lower conduct",
    userId: "seller",
    now: NOW,
    jobs: range(5, (i) => job(i, i === 0 ? { findings: [{ subjectUserId: "seller", outcome: "cleared", createdAt: NOW }] } : {})),
  },
  {
    name: "buyer and seller performance stay separate",
    userId: "buyer",
    now: NOW,
    jobs: range(5, (i) => job(i, { buyerId: "buyer", sellerId: `seller${i}` })),
  },
  {
    name: "old positive outcomes reduce certainty",
    userId: "seller",
    now: NOW,
    jobs: range(5, (i) => job(i, { fundedAt: "2026-01-01T00:00:00.000Z" })),
  },
  { name: "observed rate on a 0 to 100 scale", userId: "seller", now: NOW, jobs: [job(1)] },
  {
    name: "no-fault cancellation is neutral",
    userId: "seller",
    now: NOW,
    jobs: [job(1, { status: "cancelled", completedAt: null, submittedAt: null })],
  },
  {
    name: "no-fault refund after delivery, buyer view",
    userId: "buyer1",
    now: NOW,
    jobs: [job(1, { status: "cancelled", completedAt: null, buyerRespondedAt: null })],
  },
  {
    name: "refund after delivery with seller breach",
    userId: "seller",
    now: NOW,
    jobs: [
      job(1, {
        status: "cancelled",
        completedAt: null,
        buyerRespondedAt: null,
        findings: [{ subjectUserId: "seller", outcome: "breach", createdAt: NOW }],
      }),
    ],
  },
  {
    name: "established tier: 25 buyers over 25 jobs",
    userId: "seller",
    now: NOW,
    jobs: range(25, (i) => job(i, { fundedAt: new Date(Date.parse("2026-09-01") - i * 9 * DAY).toISOString() })),
  },
  {
    name: "extensive tier: 60 distinct buyers",
    userId: "seller",
    now: NOW,
    jobs: range(60, (i) => job(i, { fundedAt: new Date(Date.parse("2026-09-01") - i * 5 * DAY).toISOString(), rating: 1 + (i % 5) })),
  },
  ...range(30, (i) => randomCase(1000 + i)),
];

const out = {
  description:
    "bids-trust-v1 parity fixtures. Inputs are TrustJob rows (ISO dates); `expected` is the report produced by lib/trust/model.ts trustReport, generated by protocol/sdk/test/gen-trust-fixtures.mjs via tsx. Do not edit by hand.",
  model: TRUST_MODEL,
  generatedFrom: "lib/trust/model.ts",
  cases: cases.map((c) => ({
    ...c,
    expected: JSON.parse(JSON.stringify(trustReport(c.userId, c.jobs.map(toDates), new Date(c.now)))),
  })),
};

function toDates(j) {
  const d = (v) => (v === null ? null : new Date(v));
  return {
    ...j,
    fundedAt: d(j.fundedAt),
    acceptedAt: d(j.acceptedAt),
    submittedAt: d(j.submittedAt),
    completedAt: d(j.completedAt),
    deadline: d(j.deadline),
    buyerRespondedAt: d(j.buyerRespondedAt),
    findings: j.findings.map((f) => ({ ...f, createdAt: new Date(f.createdAt) })),
  };
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
// One case per line keeps the file small and diffs readable.
const { cases: rows, ...head } = out;
fs.writeFileSync(OUT, `${JSON.stringify(head).slice(0, -1)},"cases":[\n${rows.map((c) => JSON.stringify(c)).join(",\n")}\n]}\n`);
const scored = out.cases.filter((c) => c.expected.seller.score !== null || c.expected.buyer.score !== null).length;
console.log(`wrote ${out.cases.length} cases (${scored} with a score) to ${path.relative(repoRoot, OUT)}`);
