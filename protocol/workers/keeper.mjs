// Keeper: calls every permissionless, deadline-driven function that is due.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Nothing here needs a privileged key: anyone may run it, and the reference
// verifier and provider run the same pass opportunistically. State comes from
// chain events (RoundOpened, JobPosted, Submitted, Appealed) plus onchain
// reads; the keeper keeps no state of its own beyond "already terminal" sets.
//
// Due conditions (spec, protocol lifecycle; PassEscrow and VerifierPanel):
//   panel  draw(r, snapshot)  Pending, anchor < block.number <= anchor + 256 (snapshot
//                             from the round's latest DrawSnapshot event)
//          reanchor(r)        Pending, block.number > anchor + 256
//          abandon(r)         Pending, now > createdAt + drawTimeout
//   escrow tallyBaseline(j)   Baseline, baseline round NoPool or Voting past revealEnd
//          refundExpired(j)   Open, now >= deadline, liveSubs == 0
//          finalizeCancel(j)  Open, cancelAt != 0, now >= cancelAt, liveSubs == 0
//          forfeitTestsBond(j) Completed, Cancelled or Expired, hidden tests unsettled, now > completedAt + window
//          tally(s)           Drawing, round 1 NoPool or Voting past revealEnd
//          tallyAppeal(s)     Appealed, round 2 NoPool or Voting past revealEnd
//          finalizeFail(s)    Failed, now >= challengeEnd
//          reopenUnclaimed(s) Passed, and (job not Open, or the head of the claim queue with
//                             now > max(claimDeadline, scanAt + claim window); sdk claimWindow)
//          advanceScan(j, n)  a Passed submission waits behind more than SCAN_STEP terminal ones
//
// CLI: node protocol/workers/keeper.mjs --network <json> --key-env KEEPER_KEY [--interval-ms 2000] [--once]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LogFollower, loop } from "./lib/wake.mjs";
import { claimWindow, drawArgsFromEvents } from "../sdk/contracts.mjs";
import { createSender } from "./lib/tx.mjs";
import {
  accountFromKeyEnv, assertLocalChain, chainNow, contractHandles, loadAbis, loadNetwork, makeClients, makeLogger,
  parseArgs, runCli,
} from "./lib/context.mjs";

export const JOB = Object.freeze({ None: 0, Baseline: 1, Open: 2, Completed: 3, Cancelled: 4, Expired: 5, BadJob: 6 });
export const SUB = Object.freeze({
  None: 0, Drawing: 1, Voting: 2, Passed: 3, Failed: 4, Appealed: 5, Claimed: 6, Lapsed: 7, FailedFinal: 8, Inconclusive: 9,
});
export const ROUND = Object.freeze({ Pending: 0, Voting: 1, Resolved: 2, NoPool: 3, Released: 4 });
const BLOCKHASH_WINDOW = 256n;

/** Escrow and panel functions the keeper may call (its tx policy). */
/** Terminal submissions advanceScan passes per call when the scan is behind. */
export const SCAN_STEP = 256;

export const KEEPER_FUNCTIONS = Object.freeze({
  escrow: ["tallyBaseline", "refundExpired", "finalizeCancel", "forfeitTestsBond", "tally", "tallyAppeal", "finalizeFail", "reopenUnclaimed", "advanceScan"],
  panel: ["draw", "reanchor", "abandon"],
});

/** Tx policy allowing only the keeper functions, with zero value. */
export function keeperAllow(c) {
  return {
    [c.escrow.address.toLowerCase()]: [...KEEPER_FUNCTIONS.escrow],
    [c.panel.address.toLowerCase()]: [...KEEPER_FUNCTIONS.panel],
  };
}

export class KeeperState {
  constructor() {
    this.doneJobs = new Set();
    this.doneSubs = new Set();
    this.doneRounds = new Set();
    this.consts = null;
  }
}

const read = (pc, h, functionName, args = []) => pc.readContract({ address: h.address, abi: h.abi, functionName, args });

/** True when tally* may resolve the round now. */
export function roundResolvable(info, now) {
  const [status, , , , revealEnd] = info;
  return Number(status) === ROUND.NoPool || (Number(status) === ROUND.Voting && now > BigInt(revealEnd));
}

/**
 * One keeper pass. Returns the list of calls it sent.
 * @param {{ publicClient: any, sender: ReturnType<typeof createSender>, c: Record<string, {address: string, abi: any[]}>,
 *   events: any[], state: KeeperState, log?: (m: string) => void, scope?: { jobs?: Set<string>, rounds?: Set<string> } }} o
 */
export async function keeperPass({ publicClient: pc, sender, c, events, state, log = () => {} }) {
  if (!state.consts) {
    state.consts = {
      hiddenWindow: BigInt(await read(pc, c.escrow, "HIDDEN_REVEAL_WINDOW")),
      drawTimeout: BigInt(await read(pc, c.panel, "drawTimeout")),
    };
  }
  const { now, block } = await chainNow(pc);
  const sent = [];
  const call = async (role, functionName, args, why) => {
    const r = await sender.trySend({ address: c[role].address, abi: c[role].abi, functionName, args });
    if (r) {
      const shown = functionName === "draw" ? String(args[0]) : args.join(",");
      sent.push(`${functionName}(${shown})`);
      log(`${functionName}(${shown}) ${why}`);
    }
    return r;
  };

  // Rounds that still need a draw, reanchor or abandon.
  for (const e of events) {
    if (e.eventName !== "RoundOpened") continue;
    const id = e.args.roundId;
    const key = String(id);
    if (state.doneRounds.has(key)) continue;
    const info = await read(pc, c.panel, "roundInfo", [id]);
    if (Number(info[0]) !== ROUND.Pending) {
      state.doneRounds.add(key);
      continue;
    }
    const anchor = BigInt(info[2]);
    const params = await read(pc, c.panel, "roundParams", [id]);
    const createdAt = BigInt(params[5]);
    if (now > createdAt + state.consts.drawTimeout) await call("panel", "abandon", [id], "(draw timeout)");
    // The tx lands in block + 1: draw needs anchor < block + 1 <= anchor + 256.
    else if (block >= anchor && block + 1n <= anchor + BLOCKHASH_WINDOW) {
      const args = drawArgsFromEvents(events, id);
      if (args) await call("panel", "draw", args, "(anchor mined)");
    } else if (block + 1n > anchor + BLOCKHASH_WINDOW) await call("panel", "reanchor", [id], "(anchor blockhash expired)");
  }

  // Jobs.
  for (const e of events) {
    if (e.eventName !== "JobPosted") continue;
    const id = e.args.jobId;
    const key = String(id);
    if (state.doneJobs.has(key)) continue;
    const j = await read(pc, c.escrow, "job", [id]);
    const st = Number(j.status);
    if (st === JOB.Baseline) {
      const info = await read(pc, c.panel, "roundInfo", [j.baselineRound]);
      if (roundResolvable(info, now)) await call("escrow", "tallyBaseline", [id], "(baseline round over)");
    } else if (st === JOB.Open) {
      if (Number(j.liveSubs) === 0 && now >= BigInt(j.deadline)) await call("escrow", "refundExpired", [id], "(deadline passed)");
      else if (Number(j.liveSubs) === 0 && BigInt(j.cancelAt) !== 0n && now >= BigInt(j.cancelAt))
        await call("escrow", "finalizeCancel", [id], "(cancel cooldown over)");
    } else if (st === JOB.Completed || st === JOB.Cancelled || st === JOB.Expired) {
      // Cancelled and Expired jobs with a failed submission also wait for
      // the hidden tests to be revealed (game-theory-r2-05).
      const hidden = BigInt(j.hiddenTestsHash) !== 0n;
      if (!hidden || j.testsSettled) state.doneJobs.add(key);
      else if (now > BigInt(j.completedAt) + state.consts.hiddenWindow)
        await call("escrow", "forfeitTestsBond", [id], "(hidden tests not revealed in time)");
    } else if (st !== JOB.None) state.doneJobs.add(key);
  }

  // Submissions.
  for (const e of events) {
    if (e.eventName !== "Submitted") continue;
    const id = e.args.subId;
    const key = String(id);
    if (state.doneSubs.has(key)) continue;
    const s = await read(pc, c.escrow, "sub", [id]);
    const st = Number(s.status);
    if (st === SUB.Drawing || st === SUB.Voting) {
      const info = await read(pc, c.panel, "roundInfo", [s.round1]);
      if (roundResolvable(info, now)) await call("escrow", "tally", [id], "(round 1 over)");
    } else if (st === SUB.Appealed) {
      const info = await read(pc, c.panel, "roundInfo", [s.round2]);
      if (roundResolvable(info, now)) await call("escrow", "tallyAppeal", [id], "(appeal round over)");
    } else if (st === SUB.Failed) {
      if (now >= BigInt(s.challengeEnd)) await call("escrow", "finalizeFail", [id], "(appeal window over)");
    } else if (st === SUB.Passed) {
      const j = await read(pc, c.escrow, "job", [s.jobId]);
      if (Number(j.status) !== JOB.Open) await call("escrow", "reopenUnclaimed", [id], "(job closed)");
      else {
        // The escrow's window: only the head lapses, after
        // max(claimDeadline, scanAt + claim window) (dapp-decentral-r2-01).
        const win = await claimWindow(pc, c.escrow, id);
        if (win.behind > SCAN_STEP) await call("escrow", "advanceScan", [win.jobId, BigInt(SCAN_STEP)], "(claim scan behind)");
        else if (win.isHead && now > win.claimBy) await call("escrow", "reopenUnclaimed", [id], "(claim window over)");
      }
    } else if (st >= SUB.Claimed) state.doneSubs.add(key);
  }
  return sent;
}

/**
 * Start a keeper loop.
 * @param {{ network: any, account?: any, walletClient?: any, publicClient?: any, abis?: any,
 *   intervalMs?: number, log?: (m: string) => void, cursorFile?: string }} o
 * @returns {Promise<{ address: string, tick: () => Promise<string[]>, stop: () => Promise<void> }>}
 */
export async function startKeeper(o) {
  const k = await createKeeper(o);
  const handle = loop(k.tick, { intervalMs: o.intervalMs ?? 1000, onError: (e) => k.log(`error: ${e.shortMessage ?? e.message}`) });
  return { address: k.address, tick: k.tick, stop: handle.stop };
}

export async function createKeeper(o) {
  const abis = await loadAbis(o.abis);
  const { publicClient, walletClient } = makeClients(o);
  if (!walletClient) throw new Error("keeper needs an account or walletClient");
  const c = contractHandles(o.network, abis);
  const log = o.log ?? makeLogger(`keeper ${walletClient.account.address.slice(0, 8)}`);
  const sender = createSender({
    publicClient,
    walletClient,
    policy: { chainId: Number(o.network.chainId), allow: keeperAllow(c), maxValue: 0n },
  });
  const follower = new LogFollower({ client: publicClient, network: o.network, abis, roles: ["escrow", "panel"], cursorFile: o.cursorFile });
  const state = new KeeperState();
  let busy = null;
  const tick = async () => {
    // Serialize ticks: a manual tick() and the loop never overlap.
    while (busy) await busy;
    busy = (async () => {
      await follower.poll();
      return keeperPass({ publicClient, sender, c, events: follower.events, state, log });
    })();
    try {
      return await busy;
    } finally {
      busy = null;
    }
  };
  return { address: sender.address, tick, log };
}

async function main(argv) {
  const { flags } = parseArgs(argv, { booleans: ["once"] });
  const network = loadNetwork(flags.network);
  const account = accountFromKeyEnv(flags["key-env"]);
  const { publicClient } = makeClients({ network });
  assertLocalChain(await publicClient.getChainId());
  console.log("PassPay keeper. UNAUDITED / TESTNET ONLY. Local anvil only.");
  if (flags.once) {
    const k = await createKeeper({ network, account, publicClient });
    const sent = await k.tick();
    console.log(sent.length ? sent.join("\n") : "nothing due");
    return;
  }
  const k = await startKeeper({ network, account, publicClient, intervalMs: Number(flags["interval-ms"] ?? 2000) });
  const stop = async () => {
    await k.stop();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli(main);
