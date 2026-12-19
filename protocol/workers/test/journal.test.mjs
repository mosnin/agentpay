// Exactly-once journal. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Journal, journalKey, recordOnce, readRecord, JournalError } from "../lib/journal.mjs";
import { newSalt } from "../../sdk/verdict.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "passpay-journal-"));
const ESCROW = "0x00000000000000000000000000000000000000E5";
const JOURNAL = path.join(path.dirname(fileURLToPath(import.meta.url)), "../lib/journal.mjs");

test("journalKey layout is chainId:escrow:roundId:phase", () => {
  assert.equal(journalKey({ chainId: 31337, escrow: ESCROW, roundId: 7n, phase: "vote" }), `31337:${ESCROW.toLowerCase()}:7:vote`);
  assert.throws(() => journalKey({ chainId: 1, escrow: ESCROW, phase: "vote" }), JournalError);
});

test("two concurrent recordOnce calls on the same key give one winner", async () => {
  const dir = tmp();
  let calls = 0;
  const make = (v) => async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 20));
    return { salt: v };
  };
  const [a, b] = await Promise.all([recordOnce(dir, "k", make("A")), recordOnce(dir, "k", make("B"))]);
  assert.equal(calls, 2, "both raced through create()");
  assert.deepEqual(a, b, "both callers observe the same durable value");
  assert.ok(["A", "B"].includes(a.salt));
  assert.deepEqual(await readRecord(dir, "k"), a);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no temp files left behind");
});

test("concurrent recordOnce across processes gives one winner", async () => {
  const dir = tmp();
  const child = (tag) =>
    new Promise((resolve, reject) => {
      const p = spawn(
        process.execPath,
        ["--input-type=module", "-e", `import { recordOnce } from ${JSON.stringify(JOURNAL)};
           const v = await recordOnce(${JSON.stringify(dir)}, "x", async () => ({ who: ${JSON.stringify(tag)} }));
           process.stdout.write(JSON.stringify(v));`],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child ${tag} exit ${code}`))));
    });
  const results = await Promise.all(["p1", "p2", "p3", "p4"].map(child));
  assert.equal(new Set(results.map((r) => r.who)).size, 1, JSON.stringify(results));
});

test("a crash after prepare and before commit reuses the same salt", async () => {
  const dir = tmp();
  const scope = { chainId: 31337, escrow: ESCROW };
  const roundId = 12n;
  // Process 1: prepares the vote (salt and verdict are durable), then crashes
  // before sending commitVote: nothing is written for the "commit" phase.
  const j1 = new Journal(dir, scope);
  const prepared = await j1.once(roundId, "vote", () => ({ verdict: 1, resultHash: `0x${"ab".repeat(32)}`, salt: newSalt() }));
  assert.equal(await j1.get(roundId, "commit"), null);
  // A crash can also leave a half-written temp file behind; it is ignored.
  fs.writeFileSync(path.join(dir, "garbage.json.1234.tmp"), "{");
  // Process 2 (restart): preparing again returns the SAME salt and verdict,
  // so the commit it sends matches the one a reveal will open.
  const j2 = new Journal(dir, scope);
  const again = await j2.once(roundId, "vote", () => ({ verdict: 2, resultHash: `0x${"cd".repeat(32)}`, salt: newSalt() }));
  assert.deepEqual(again, prepared);
  // The commit phase is recorded once; a second commit attempt sees it.
  const c1 = await j2.once(roundId, "commit", () => ({ tx: "0x01" }));
  const c2 = await j2.once(roundId, "commit", () => ({ tx: "0x02" }));
  assert.deepEqual(c1, c2);
  // A different round or deployment is a different key.
  const other = await new Journal(dir, { chainId: 1, escrow: ESCROW }).once(roundId, "vote", () => ({ salt: "other" }));
  assert.equal(other.salt, "other");
});

test("a journal file holding another key is an error, not a silent hit", async () => {
  const dir = tmp();
  await recordOnce(dir, "a", () => ({ v: 1 }));
  const [f] = fs.readdirSync(dir);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  rec.key = "b";
  fs.writeFileSync(path.join(dir, f), JSON.stringify(rec));
  await assert.rejects(readRecord(dir, "a"), JournalError);
});

test("records are private files and bigints survive as strings", async () => {
  const dir = tmp();
  await recordOnce(dir, "big", () => ({ amount: 10n ** 20n }));
  assert.deepEqual(await readRecord(dir, "big"), { amount: "100000000000000000000" });
  const [f] = fs.readdirSync(dir);
  assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
});
