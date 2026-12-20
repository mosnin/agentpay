// Optional, unprivileged indexer: folds protocol events into a snapshot that
// anyone can rebuild, and a verifier for snapshots served by someone else.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// A consumer may use a snapshot only after verifySnapshot() passes, and must
// keep direct log scans as the fallback. No indexer is privileged.
import { getAddress } from "viem";
import { CONTRACT_NAMES, decodeLogs, loadArtifacts, protocolEventAbi } from "./contracts.mjs";
import { scanLogs } from "./events.mjs";
import { OUTCOME } from "./verdict.mjs";
import { SCORE_VERSION, scoreBuyer, scoreProvider, scoreVerifier } from "./trust.mjs";

export const SNAPSHOT_VERSION = "passpay-snapshot/v1";
const SPOT = 20;

/** JSON.stringify that writes bigints as decimal strings. */
export function toJson(value, space) {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), space);
}

const PASSISH = (o) => Number(o) === OUTCOME.PASS || Number(o) === OUTCOME.PASS_PUBLIC_ONLY;

/**
 * Fold decoded protocol events (chain order) into job and submission views.
 * @param {any[]} events decoded logs ({eventName, args, ...})
 */
export function foldState(events) {
  const jobs = {};
  const subs = {};
  const roundToSub = {};
  const operators = {};
  for (const e of events) {
    const a = e.args ?? {};
    switch (e.eventName) {
      case "JobPosted": {
        const id = String(a.jobId);
        jobs[id] = {
          jobId: id,
          status: "Baseline",
          payer: a.payer,
          controller: a.controller,
          refundTo: a.refundTo,
          termsHash: a.termsHash,
          termsCID: a.termsCID,
          reward: a.reward,
          verifierFee: a.verifierFee,
          claimBond: a.claimBond,
          appealBond: a.appealBond,
          testsBond: a.testsBond,
          hiddenTestsHash: a.hiddenTestsHash,
          deadline: a.deadline,
          windows: a.windows,
          postedBlock: e.blockNumber,
          subs: [],
        };
        break;
      }
      case "BaselineTallied": {
        const j = jobs[String(a.jobId)];
        if (j) {
          j.baselineOutcome = Number(a.outcome);
          j.status = Number(a.outcome) === OUTCOME.FAIL ? "Open" : "BadJob";
        }
        break;
      }
      case "Submitted": {
        const id = String(a.subId);
        subs[id] = { subId: id, jobId: String(a.jobId), provider: a.provider, status: "Drawing", round1: String(a.roundId), patchCID: a.patchCID };
        roundToSub[String(a.roundId)] = id;
        jobs[String(a.jobId)]?.subs.push(id);
        break;
      }
      case "Drawn": {
        const s = subs[roundToSub[String(a.roundId)]];
        if (s && s.status === "Drawing") s.status = "Voting";
        break;
      }
      case "Tallied": {
        const s = subs[String(a.subId)];
        if (s) {
          s.verdict = Number(a.outcome);
          s.status = PASSISH(a.outcome) ? "Passed" : Number(a.outcome) === OUTCOME.FAIL ? "Failed" : "Inconclusive";
        }
        break;
      }
      case "Appealed": {
        const s = subs[String(a.subId)];
        if (s) {
          s.status = "Appealed";
          s.round2 = String(a.roundId);
          s.appellant = a.appellant;
          roundToSub[String(a.roundId)] = s.subId;
        }
        break;
      }
      case "AppealTallied": {
        const s = subs[String(a.subId)];
        if (s) {
          const passed = a.overturned ? !PASSISH(s.verdict) : PASSISH(s.verdict);
          // The escrow emits FailFinal before AppealTallied on a final FAIL,
          // so a submission already marked FailedFinal keeps that status.
          if (s.status !== "FailedFinal") s.status = passed ? "Passed" : "FailedFinal";
          s.final = true;
          s.appealOutcome = Number(a.outcome);
        }
        break;
      }
      case "Completed": {
        const j = jobs[String(a.jobId)];
        if (j) {
          j.status = "Completed";
          j.winner = String(a.subId);
        }
        const s = subs[String(a.subId)];
        if (s) {
          s.status = "Claimed";
          s.key = a.key;
        }
        break;
      }
      case "Lapsed":
        if (subs[String(a.subId)]) subs[String(a.subId)].status = "Lapsed";
        break;
      case "FailFinal":
        if (subs[String(a.subId)]) subs[String(a.subId)].status = "FailedFinal";
        break;
      case "CancelRequested":
        if (jobs[String(a.jobId)]) jobs[String(a.jobId)].cancelAt = a.cancelAt;
        break;
      case "Cancelled":
        if (jobs[String(a.jobId)]) jobs[String(a.jobId)].status = "Cancelled";
        break;
      case "Expired":
        if (jobs[String(a.jobId)]) jobs[String(a.jobId)].status = "Expired";
        break;
      case "Registered":
        if (a.addr ?? a.account) operators[String(a.addr ?? a.account).toLowerCase()] = a.operatorId;
        break;
      case "LinkCleared": {
        const who = a.addr ?? a.account ?? a.who;
        if (who) delete operators[String(who).toLowerCase()];
        break;
      }
      default:
    }
  }
  return { jobs, subs, operators };
}

async function timestamps(client, blockNumbers) {
  const out = new Map();
  for (const n of blockNumbers) {
    if (out.has(n)) continue;
    const b = await client.getBlock({ blockNumber: n });
    out.set(n, Number(b.timestamp));
  }
  return out;
}

/**
 * Build a snapshot of the deployment named by `network` up to `toBlock`.
 * @param {{ client: any, network: any, toBlock?: bigint|number, abis?: Record<string, any[]>, step?: bigint|number }} o
 */
export async function buildSnapshot({ client, network, toBlock, abis, step }) {
  const all = abis ?? (await loadArtifacts());
  const addresses = Object.entries(network.contracts ?? {})
    .filter(([role, a]) => a && CONTRACT_NAMES[role] && Array.isArray(all[CONTRACT_NAMES[role]]))
    .map(([, a]) => getAddress(a));
  const anchorBlock = toBlock === undefined ? await client.getBlockNumber() : BigInt(toBlock);
  const anchor = await client.getBlock({ blockNumber: anchorBlock });
  const raw = addresses.length
    ? await scanLogs({ client, address: addresses, fromBlock: BigInt(network.deploymentBlock ?? 0), toBlock: anchorBlock, step })
    : [];
  const decoded = decodeLogs(raw, protocolEventAbi(all));
  const ts = await timestamps(client, [...new Set(decoded.map((e) => e.blockNumber))]);
  for (const e of decoded) e.timestamp = ts.get(e.blockNumber);
  const state = foldState(decoded);
  const now = Number(anchor.timestamp);
  const opts = { operatorOf: state.operators, feeUnit: network.feeUnit, rewardUnit: network.rewardUnit };
  const providers = [...new Set(decoded.filter((e) => e.eventName === "ProviderOutcome").map((e) => String(e.args.provider).toLowerCase()))];
  const buyers = [...new Set(decoded.filter((e) => e.eventName === "BuyerOutcome").map((e) => String(e.args.buyerOperator ?? e.args.buyerOp).toLowerCase()))];
  const verifiers = [...new Set(decoded.filter((e) => e.eventName === "VerifierOutcome").map((e) => String(e.args.verifier).toLowerCase()))];
  const scores = {
    version: SCORE_VERSION,
    providers: Object.fromEntries(providers.map((p) => [p, scoreProvider(decoded, p, now, opts)])),
    buyers: Object.fromEntries(buyers.map((b) => [b, scoreBuyer(decoded, b, now, opts)])),
    verifiers: Object.fromEntries(verifiers.map((v) => [v, scoreVerifier(decoded, v, now, opts)])),
  };
  const snap = {
    version: SNAPSHOT_VERSION,
    unaudited: true,
    chainId: network.chainId,
    contracts: network.contracts,
    deploymentBlock: network.deploymentBlock,
    ...(network.feeUnit !== undefined ? { feeUnit: network.feeUnit } : {}),
    ...(network.rewardUnit !== undefined ? { rewardUnit: network.rewardUnit } : {}),
    anchorBlock: anchorBlock.toString(),
    anchorHash: anchor.hash,
    eventCount: decoded.length,
    lastEvents: decoded.slice(-SPOT).map((e) => ({
      address: e.address,
      blockNumber: e.blockNumber.toString(),
      logIndex: e.logIndex,
      transactionHash: e.transactionHash,
      eventName: e.eventName,
    })),
    jobs: state.jobs,
    subs: state.subs,
    operators: state.operators,
    scores,
  };
  return JSON.parse(toJson(snap));
}

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}

/**
 * Verify a snapshot against RPC. The anchor block hash and the last (up to)
 * 20 events must exist onchain exactly as recorded, and then the whole
 * snapshot (jobs, subs, operators, scores, event count) is rebuilt from a
 * fresh log scan up to anchorBlock and must match field for field. A
 * snapshot whose derived state was edited is rejected.
 * @param {{ network?: any, abis?: Record<string, any[]>, step?: bigint|number }} [o]
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function verifySnapshot(client, snap, { network, abis, step } = {}) {
  if (!snap || snap.version !== SNAPSHOT_VERSION) return { ok: false, reason: "unknown snapshot version" };
  if (network && Number(network.chainId) !== Number(snap.chainId)) return { ok: false, reason: "chainId mismatch" };
  if (network) {
    for (const [k, a] of Object.entries(network.contracts ?? {}))
      if (a && snap.contracts?.[k] && getAddress(a) !== getAddress(snap.contracts[k])) return { ok: false, reason: `contract ${k} mismatch` };
  }
  const chainId = await client.getChainId();
  if (Number(chainId) !== Number(snap.chainId)) return { ok: false, reason: "RPC chainId differs from snapshot" };
  const block = await client.getBlock({ blockNumber: BigInt(snap.anchorBlock) }).catch(() => null);
  if (!block || block.hash !== snap.anchorHash) return { ok: false, reason: "anchorHash does not match RPC" };
  for (const ev of snap.lastEvents ?? []) {
    const logs = await client.getLogs({ address: ev.address, fromBlock: BigInt(ev.blockNumber), toBlock: BigInt(ev.blockNumber) });
    const hit = logs.find((l) => l.transactionHash === ev.transactionHash && Number(l.logIndex) === Number(ev.logIndex));
    if (!hit) return { ok: false, reason: `event ${ev.eventName} at block ${ev.blockNumber} not found onchain` };
  }
  // Recompute. The caller's network (when given) fixes the contracts, the
  // deployment block and the score units, so a snapshot cannot shrink its own
  // scan range or change units to move scores.
  const net = {
    chainId: snap.chainId,
    contracts: network?.contracts ?? snap.contracts,
    deploymentBlock: network?.deploymentBlock ?? snap.deploymentBlock,
    ...((network?.feeUnit ?? snap.feeUnit) !== undefined ? { feeUnit: network?.feeUnit ?? snap.feeUnit } : {}),
    ...((network?.rewardUnit ?? snap.rewardUnit) !== undefined ? { rewardUnit: network?.rewardUnit ?? snap.rewardUnit } : {}),
  };
  let rebuilt;
  try {
    rebuilt = await buildSnapshot({ client, network: net, toBlock: BigInt(snap.anchorBlock), abis, step });
  } catch (e) {
    return { ok: false, reason: `cannot rebuild the snapshot: ${e.message}` };
  }
  if (rebuilt.anchorHash !== snap.anchorHash) return { ok: false, reason: "anchorHash does not match RPC" };
  for (const k of ["eventCount", "lastEvents", "jobs", "subs", "operators", "scores", "contracts", "deploymentBlock"]) {
    if (toJson(canonical(rebuilt[k] ?? null)) !== toJson(canonical(snap[k] ?? null)))
      return { ok: false, reason: `${k} does not match a rebuild from onchain logs` };
  }
  return { ok: true };
}
