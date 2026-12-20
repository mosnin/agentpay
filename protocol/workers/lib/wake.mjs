// Bounded getLogs polling with a cursor file, for the reference workers.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Workers discover work only from chain events. A LogFollower scans the
// protocol contracts from a cursor to the latest block in bounded ranges
// (sdk/events scanLogs, at most `step` blocks per eth_getLogs), decodes the
// logs with the protocol ABIs, appends them to an in-memory list and writes the
// next block to a cursor file (atomic rename). The in-memory list is rebuilt
// from `fromBlock` on every start unless `resume` is set, so a restarted worker
// sees the full history; the journal and onchain reads make every action
// idempotent, so replaying events is safe.
import fs from "node:fs";
import path from "node:path";
import { getAddress } from "viem";
import { scanLogs } from "../../sdk/events.mjs";
import { decodeLogs, protocolEventAbi } from "../../sdk/contracts.mjs";

/** Read a cursor file ({chainId, next}); null when absent or for another chain. */
export function readCursor(file, chainId) {
  if (!file) return null;
  try {
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    if (chainId !== undefined && Number(c.chainId) !== Number(chainId)) return null;
    return BigInt(c.next);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

/** Atomically write a cursor file. */
export function writeCursor(file, chainId, next) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ chainId: Number(chainId), next: String(next) }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export class LogFollower {
  /**
   * @param {{ client: any, network: any, abis: Record<string, any[]>, roles?: string[],
   *   fromBlock?: bigint|number, cursorFile?: string, resume?: boolean, step?: bigint|number }} o
   */
  constructor({ client, network, abis, roles = ["escrow", "panel", "registry", "ledger"], fromBlock, cursorFile, resume = false, step = 2000n }) {
    this.client = client;
    this.chainId = network.chainId;
    this.addresses = roles.map((r) => network.contracts?.[r]).filter(Boolean).map((a) => getAddress(a));
    this.eventAbi = protocolEventAbi(abis);
    this.cursorFile = cursorFile;
    this.step = BigInt(step);
    const start = BigInt(fromBlock ?? network.deploymentBlock ?? 0);
    const saved = resume ? readCursor(cursorFile, this.chainId) : null;
    this.next = saved !== null && saved > start ? saved : start;
    this.events = [];
  }

  /** Fetch and decode logs up to the latest block. Returns only the new events. */
  async poll() {
    const latest = await this.client.getBlockNumber();
    if (latest < this.next) return [];
    const raw = await scanLogs({ client: this.client, address: this.addresses, fromBlock: this.next, toBlock: latest, step: this.step });
    const fresh = decodeLogs(raw, this.eventAbi);
    this.events.push(...fresh);
    this.next = latest + 1n;
    writeCursor(this.cursorFile, this.chainId, this.next);
    return fresh;
  }

  /** All events seen so far with this name (optionally filtered). */
  find(name, pred = () => true) {
    return this.events.filter((e) => e.eventName === name && pred(e.args, e));
  }
}

/**
 * Run `fn` every `intervalMs` until stopped, never overlapping. Errors are
 * reported to `onError` and the loop continues.
 * @returns {{ stop: () => Promise<void>, running: () => boolean }}
 */
export function loop(fn, { intervalMs = 500, onError = (e) => console.error(e) } = {}) {
  let stopped = false;
  let timer = null;
  let current = Promise.resolve();
  const step = async () => {
    if (stopped) return;
    try {
      await fn();
    } catch (e) {
      if (!stopped) onError(e);
    }
    if (!stopped) timer = setTimeout(() => (current = step()), intervalMs);
  };
  timer = setTimeout(() => (current = step()), 0);
  return {
    running: () => !stopped,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current.catch(() => {});
    },
  };
}
