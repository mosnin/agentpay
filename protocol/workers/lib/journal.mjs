// Exactly-once file journal for the reference workers.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Provenance: adapted from agenteconomy runtime/journal.mjs (commit 301038f),
// functions readRecord and recordOnce. Changes: records are wrapped as
// {key, value, at} and the key is checked on read (a hash collision or a
// misplaced file is an error, not a silent hit); a JSON replacer stores
// bigints as strings; leftover temp files from a crash are ignored; a
// Journal class binds the PassPay key layout
// `${chainId}:${escrow}:${roundId}:${phase}`. See protocol/vendor/agenteconomy.json.
//
// Guarantee: for one key, every caller (concurrent, or after a crash and
// restart) observes the same value. The first create() whose record reaches the
// directory through an atomic link(2) wins; the file is written with flush and
// the directory is fsynced before the value is returned. A caller that loses
// the race discards its own value and returns the winner's.
//
// The verifier writes the vote (verdict, resultHash, salt) under phase "vote"
// BEFORE it sends commitVote, so a crash can never lose a salt (which would
// make the reveal impossible) or produce a second, different commitment.
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";

const filename = (key) => `${createHash("sha256").update(key).digest("hex")}.json`;
const replacer = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

/** Thrown when a journal file exists but does not hold the expected key. */
export class JournalError extends Error {
  constructor(message) {
    super(message);
    this.name = "JournalError";
  }
}

/** PassPay journal key. */
export function journalKey({ chainId, escrow, roundId, phase }) {
  if (chainId === undefined || !escrow || roundId === undefined || !phase)
    throw new JournalError("journalKey needs chainId, escrow, roundId and phase");
  return `${Number(chainId)}:${String(escrow).toLowerCase()}:${String(roundId)}:${phase}`;
}

/** Read the value stored under `key`, or null when absent. */
export async function readRecord(dir, key) {
  if (!dir) return null;
  let text;
  try {
    text = await fs.readFile(path.join(dir, filename(key)), "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return null;
  }
  const rec = JSON.parse(text);
  if (rec?.key !== key) throw new JournalError(`journal file for ${key} holds ${rec?.key}`);
  return rec.value;
}

async function syncDir(dir) {
  const h = await fs.open(dir, "r");
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}

/**
 * Return the durable value for `key`, creating it with `create()` exactly once.
 * Without a directory there is no durability and create() is simply called.
 * @template T
 * @param {string|null|undefined} dir
 * @param {string} key
 * @param {() => T | Promise<T>} create
 * @returns {Promise<T>}
 */
export async function recordOnce(dir, key, create) {
  if (!dir) return create();
  const cached = await readRecord(dir, key);
  if (cached !== null) return cached;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, filename(key));
  const value = await create();
  if (value === null || value === undefined) throw new JournalError(`recordOnce(${key}): create() returned nothing`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ key, value, at: Date.now() }, replacer), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  try {
    await fs.link(tmp, file);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  } finally {
    await fs.unlink(tmp);
  }
  await syncDir(dir);
  return readRecord(dir, key);
}

/** Remove a record (used only by tests and explicit operator resets). */
export async function clearRecord(dir, key) {
  if (dir) await fs.rm(path.join(dir, filename(key)), { force: true });
}

/** A journal bound to one deployment (chainId and escrow address). */
export class Journal {
  /**
   * @param {string|null} dir directory, or null for an in-memory (non-durable) journal
   * @param {{ chainId: number|bigint, escrow: string }} scope
   */
  constructor(dir, { chainId, escrow }) {
    this.dir = dir;
    this.chainId = Number(chainId);
    this.escrow = String(escrow).toLowerCase();
    this.mem = new Map();
  }
  key(roundId, phase) {
    return journalKey({ chainId: this.chainId, escrow: this.escrow, roundId, phase });
  }
  /** Durable once-per-(id, phase) value. `id` is a round id or any scoped id such as "job:3". */
  async once(id, phase, create) {
    const key = this.key(id, phase);
    if (this.dir) return recordOnce(this.dir, key, create);
    if (!this.mem.has(key)) this.mem.set(key, Promise.resolve().then(create).then((v) => JSON.parse(JSON.stringify(v, replacer))));
    return this.mem.get(key);
  }
  async get(id, phase) {
    const key = this.key(id, phase);
    if (this.dir) return readRecord(this.dir, key);
    return this.mem.has(key) ? this.mem.get(key) : null;
  }
  async has(id, phase) {
    return (await this.get(id, phase)) !== null;
  }
}
