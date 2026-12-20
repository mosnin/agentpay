// Event-folded protocol state for the PassPay dApp, plus the role and time
// aware action table. Pure functions only: no RPC, no DOM, no React, so the
// whole state machine can be tested in node (protocol/dapp/test/state.test.mjs).
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Input events are decoded logs in chain order:
//   { eventName, args, blockNumber, logIndex, timestamp?, contract? }
// `timestamp` is the block timestamp in seconds (the loader attaches it).
// `contract` is the role ("escrow", "registry", "panel", "ledger") that emitted
// the log; it is needed only for names two contracts share (Withdrawn).
//
// The rules mirror protocol/contracts/src/PassEscrow.sol and VerifierPanel.sol.
// The contracts stay authoritative: every action here is only an offer, and the
// wallet simulates the call before it is sent.

export const JOB_STATUS = Object.freeze(["None", "Baseline", "Open", "Completed", "Cancelled", "Expired", "BadJob"]);
export const SUB_STATUS = Object.freeze([
  "None", "Drawing", "Voting", "Passed", "Failed", "Appealed", "Claimed", "Lapsed", "FailedFinal", "Inconclusive",
]);
export const ROUND_STATUS = Object.freeze(["Pending", "Voting", "Resolved", "NoPool", "Released"]);
export const OUTCOME = Object.freeze({ NONE: 0, PASS: 1, FAIL: 2, PASS_PUBLIC_ONLY: 3, FLAKY: 4, NO_QUORUM: 5, NO_POOL: 6 });
export const OUTCOME_LABEL = Object.freeze({
  0: "none", 1: "PASS", 2: "FAIL", 3: "PASS_PUBLIC_ONLY", 4: "FLAKY", 5: "NO_QUORUM", 6: "NO_POOL",
});
export const TERMINAL_SUB = Object.freeze(new Set(["Claimed", "Lapsed", "FailedFinal", "Inconclusive"]));
export const TERMINAL_JOB = Object.freeze(new Set(["Completed", "Cancelled", "Expired", "BadJob"]));
export const BASELINE_SUBREF_BASE = 2n ** 128n - 1n;
export const ZERO_HASH = `0x${"0".repeat(64)}`;

/** Protocol constants (PassEscrow / VerifierPanel). */
export const CONSTANTS = Object.freeze({
  COMMITTEE_N: 3,
  APPEAL_N: 5,
  CANCEL_COOLDOWN: 48 * 3600,
  HIDDEN_REVEAL_WINDOW: 3 * 86400,
  DRAW_DELAY: 2,
  BLOCKHASH_WINDOW: 256,
  DRAW_TIMEOUT: 86400,
});

const lc = (a) => (a ? String(a).toLowerCase() : "");
const num = (v) => (v === undefined || v === null ? undefined : Number(v));
const big = (v) => (v === undefined || v === null ? 0n : BigInt(v));
export const isPassClass = (o) => Number(o) === OUTCOME.PASS || Number(o) === OUTCOME.PASS_PUBLIC_ONLY;

function emptyState() {
  return { jobs: {}, subs: {}, rounds: {}, members: {}, ledger: [], lastBlock: 0n, lastTimestamp: 0 };
}

function round(state, id) {
  const k = String(id);
  if (!state.rounds[k])
    state.rounds[k] = {
      roundId: k, kind: null, jobId: null, subId: null, n: 0, k: 0, anchorBlock: 0, createdAt: 0,
      status: "Pending", members: [], commitEnd: 0, revealEnd: 0, votes: {}, outcome: OUTCOME.NONE,
      majority: [], keySealed: 0, testsShared: 0, slashedTo: null, snapshot: null,
    };
  return state.rounds[k];
}

function member(state, addr) {
  const k = lc(addr);
  if (!state.members[k])
    state.members[k] = {
      address: addr, roles: 0, encKey: ZERO_HASH, metaCID: "", relayAgentId: 0n, operatorId: null,
      stake: 0n, locked: 0n, unbonding: 0n, unbondReadyAt: 0, listed: false, slashed: 0n,
    };
  return state.members[k];
}

/**
 * Fold decoded events into {jobs, subs, rounds, members, ledger}.
 * Jobs and submissions keep the escrow's own status names (a submission stays
 * "Drawing" until tally, as PassEscrow does); use displayStatus for labels.
 * @param {any[]} events
 */
export function foldEvents(events) {
  const s = emptyState();
  for (const e of events) {
    const a = e.args ?? {};
    const ts = num(e.timestamp) ?? 0;
    if (e.blockNumber !== undefined && BigInt(e.blockNumber) >= s.lastBlock) {
      s.lastBlock = BigInt(e.blockNumber);
      if (ts) s.lastTimestamp = ts;
    }
    switch (e.eventName) {
      // ------------------------------------------------------------ panel
      case "RoundOpened": {
        const r = round(s, a.roundId);
        const ref = BigInt(a.subRef);
        if (ref > BASELINE_SUBREF_BASE) {
          r.kind = "baseline";
          r.jobId = (ref - BASELINE_SUBREF_BASE).toString();
        } else {
          r.subId = ref.toString();
        }
        r.n = num(a.n);
        r.k = num(a.k);
        r.anchorBlock = num(a.anchorBlock);
        r.createdAt = ts;
        break;
      }
      case "Reanchored":
        round(s, a.roundId).anchorBlock = num(a.anchorBlock);
        break;
      case "DrawSnapshot": {
        // The candidate list fixed at openRound or reanchor; draw takes it
        // back as calldata and the panel checks it against the stored hash.
        const r = round(s, a.roundId);
        r.anchorBlock = num(a.anchorBlock);
        r.snapshot = { addrs: [...(a.addrs ?? [])], free: [...(a.free ?? [])].map((x) => BigInt(x)), ops: [...(a.ops ?? [])] };
        break;
      }
      case "Drawn": {
        const r = round(s, a.roundId);
        r.status = "Voting";
        r.members = [...(a.members ?? [])];
        r.commitEnd = num(a.commitEnd);
        r.revealEnd = num(a.revealEnd);
        for (const m of r.members) r.votes[lc(m)] = { committed: false, revealed: false, verdict: 0, resultHash: null };
        break;
      }
      case "NoPool":
        round(s, a.roundId).status = "NoPool";
        break;
      case "VoteCommitted": {
        const r = round(s, a.roundId);
        const v = (r.votes[lc(a.voter)] ??= { committed: false, revealed: false, verdict: 0, resultHash: null });
        v.committed = true;
        break;
      }
      case "VoteRevealed": {
        const r = round(s, a.roundId);
        const v = (r.votes[lc(a.voter)] ??= { committed: true, revealed: false, verdict: 0, resultHash: null });
        v.revealed = true;
        v.verdict = num(a.verdict);
        v.resultHash = a.resultHash;
        break;
      }
      case "Resolved": {
        const r = round(s, a.roundId);
        r.outcome = num(a.outcome);
        r.majority = [...(a.majority ?? [])];
        if (r.status !== "NoPool") r.status = "Resolved";
        break;
      }
      case "Released":
        if (round(s, a.roundId).status === "Resolved") round(s, a.roundId).status = "Released";
        break;
      case "MajoritySlashed":
        round(s, a.roundId).slashedTo = a.to;
        round(s, a.roundId).status = "Released";
        break;

      // ------------------------------------------------------------ escrow
      case "JobPosted": {
        const id = String(a.jobId);
        const w = a.windows ?? {};
        s.jobs[id] = {
          jobId: id,
          status: "Baseline",
          payer: a.payer,
          controller: a.controller,
          refundTo: a.refundTo,
          termsHash: a.termsHash,
          termsCID: a.termsCID,
          reward: big(a.reward),
          verifierFee: big(a.verifierFee),
          claimBond: big(a.claimBond),
          appealBond: big(a.appealBond),
          testsBond: big(a.testsBond),
          hiddenTestsHash: a.hiddenTestsHash ?? ZERO_HASH,
          deadline: num(a.deadline),
          windows: { commit: num(w.commit), reveal: num(w.reveal), challenge: num(w.challenge), claim: num(w.claim) },
          postedAt: ts,
          postedBlock: e.blockNumber,
          baselineRound: null,
          baselineOutcome: null,
          cancelAt: 0,
          completedAt: 0,
          winner: null,
          lastFail: null,
          subs: [],
          testsSettled: big(a.testsBond) === 0n,
          hiddenRevealed: null,
          testsBondForfeited: false,
        };
        break;
      }
      case "BaselineTallied": {
        const j = s.jobs[String(a.jobId)];
        if (!j) break;
        j.baselineOutcome = num(a.outcome);
        if (j.baselineOutcome === OUTCOME.FAIL) j.status = "Open";
        else {
          j.status = "BadJob";
          j.testsSettled = true;
        }
        break;
      }
      case "Submitted": {
        const id = String(a.subId);
        s.subs[id] = {
          subId: id,
          jobId: String(a.jobId),
          provider: a.provider,
          ciphertextHash: a.ciphertextHash,
          keyCommit: a.keyCommit,
          patchCID: a.patchCID,
          round1: String(a.roundId),
          round2: null,
          status: "Drawing",
          verdict: OUTCOME.NONE,
          challengeEnd: 0,
          claimDeadline: 0,
          appellant: null,
          appealOutcome: null,
          overturned: false,
          key: null,
          submittedAt: ts,
        };
        const r = round(s, a.roundId);
        r.kind = "submission";
        r.subId = id;
        r.jobId = String(a.jobId);
        s.jobs[String(a.jobId)]?.subs.push(id);
        break;
      }
      case "KeySealed":
        round(s, a.roundId).keySealed += 1;
        break;
      case "TestsShared":
        round(s, a.roundId).testsShared += 1;
        break;
      case "Tallied": {
        const sub = s.subs[String(a.subId)];
        if (!sub) break;
        const j = s.jobs[sub.jobId];
        const o = num(a.outcome);
        if (isPassClass(o)) {
          sub.status = "Passed";
          sub.verdict = o;
          sub.challengeEnd = ts + (j?.windows.challenge ?? 0);
          sub.claimDeadline = sub.challengeEnd + (j?.windows.claim ?? 0);
        } else if (o === OUTCOME.FAIL) {
          sub.status = "Failed";
          sub.verdict = o;
          sub.challengeEnd = ts + (j?.windows.challenge ?? 0);
        } else {
          sub.status = "Inconclusive";
          sub.verdict = o;
          sub.doneAt = ts;
        }
        sub.talliedAt = ts;
        break;
      }
      case "Appealed": {
        const sub = s.subs[String(a.subId)];
        if (!sub) break;
        sub.status = "Appealed";
        sub.appellant = a.appellant;
        sub.round2 = String(a.roundId);
        const r = round(s, a.roundId);
        r.kind = "appeal";
        r.subId = sub.subId;
        r.jobId = sub.jobId;
        break;
      }
      case "AppealTallied": {
        const sub = s.subs[String(a.subId)];
        if (!sub) break;
        const j = s.jobs[sub.jobId];
        sub.appealOutcome = num(a.outcome);
        sub.overturned = Boolean(a.overturned);
        if (sub.overturned) sub.verdict = sub.appealOutcome;
        if (isPassClass(sub.verdict)) {
          sub.status = "Passed";
          sub.claimDeadline = ts + (j?.windows.claim ?? 0);
        } else {
          sub.status = "FailedFinal"; // FailFinal is emitted just before; keep it terminal
          sub.doneAt = sub.doneAt ?? ts;
        }
        break;
      }
      case "FailFinal": {
        const sub = s.subs[String(a.subId)];
        if (!sub) break;
        sub.status = "FailedFinal";
        sub.doneAt = ts;
        // The escrow remembers the latest failed submission of a job with
        // hidden tests: expiry and cancel then wait for the reveal.
        const j = s.jobs[sub.jobId];
        if (j && j.hiddenTestsHash && j.hiddenTestsHash !== ZERO_HASH) j.lastFail = sub.subId;
        break;
      }
      case "Lapsed":
        if (s.subs[String(a.subId)]) Object.assign(s.subs[String(a.subId)], { status: "Lapsed", doneAt: ts });
        break;
      case "Completed": {
        const j = s.jobs[String(a.jobId)];
        if (j) {
          j.status = "Completed";
          j.completedAt = ts;
          j.winner = String(a.subId);
        }
        const sub = s.subs[String(a.subId)];
        if (sub) {
          sub.status = "Claimed";
          sub.doneAt = ts;
          sub.key = a.key;
          if (j && sub.verdict === OUTCOME.PASS_PUBLIC_ONLY) j.testsSettled = true;
        }
        break;
      }
      case "CancelRequested":
        if (s.jobs[String(a.jobId)]) s.jobs[String(a.jobId)].cancelAt = num(a.cancelAt);
        break;
      case "Cancelled":
      case "Expired": {
        // After a failed submission on a hidden-test job the testsBond waits
        // for the reveal (or forfeit), measured from now.
        const j = s.jobs[String(a.jobId)];
        if (!j) break;
        j.status = e.eventName;
        if (j.lastFail) j.completedAt = ts;
        else j.testsSettled = true;
        break;
      }
      case "HiddenTestsRevealed": {
        const j = s.jobs[String(a.jobId)];
        if (j) {
          j.hiddenRevealed = { salt: a.salt, bundleSha256: a.bundleSha256, bundleCID: a.bundleCID };
          j.testsSettled = true;
        }
        break;
      }
      case "TestsBondForfeited": {
        const j = s.jobs[String(a.jobId)];
        if (j) Object.assign(j, { testsBondForfeited: true, testsSettled: true });
        break;
      }

      // ------------------------------------------------------------ registry
      case "Registered": {
        const m = member(s, a.addr);
        m.roles = num(a.roles);
        m.encKey = a.encKey;
        m.metaCID = a.metaCID;
        m.relayAgentId = big(a.relayAgentId);
        m.operatorId = a.operatorId;
        m.registeredAt = ts;
        break;
      }
      case "Staked":
        member(s, a.addr).stake = big(a.stake);
        break;
      case "UnbondRequested": {
        const m = member(s, a.addr);
        m.stake -= big(a.amount);
        m.unbonding += big(a.amount);
        m.unbondReadyAt = num(a.readyAt);
        break;
      }
      case "Unbonded": {
        const m = member(s, a.addr);
        m.unbonding = 0n;
        break;
      }
      case "Locked":
        member(s, a.addr).locked += big(a.amount);
        break;
      case "Unlocked":
        member(s, a.addr).locked -= big(a.amount);
        break;
      case "Slashed": {
        const m = member(s, a.v);
        m.stake -= big(a.amount);
        m.locked -= big(a.amount);
        m.slashed += big(a.amount);
        break;
      }
      case "VerifierListed":
        member(s, a.addr).listed = true;
        break;
      case "VerifierDelisted":
        member(s, a.addr).listed = false;
        break;
      case "LinkCleared": {
        const m = member(s, a.addr);
        m.relayAgentId = 0n;
        m.operatorId = null;
        break;
      }
      case "KeySet":
        member(s, a.addr).encKey = a.encKey;
        break;
      case "MetaSet":
        member(s, a.addr).metaCID = a.metaCID;
        break;

      // ------------------------------------------------------------ ledger
      case "ProviderOutcome":
      case "BuyerOutcome":
      case "VerifierOutcome":
        s.ledger.push(e);
        break;
      default:
    }
  }
  // Link baseline rounds to their jobs.
  for (const r of Object.values(s.rounds)) {
    if (r.kind === "baseline" && s.jobs[r.jobId]) s.jobs[r.jobId].baselineRound = r.roundId;
    if (!r.kind && r.subId && s.subs[r.subId]) r.kind = s.subs[r.subId].round2 === r.roundId ? "appeal" : "submission";
  }
  for (const j of Object.values(s.jobs)) j.liveSubs = j.subs.filter((id) => !TERMINAL_SUB.has(s.subs[id]?.status)).length;
  return s;
}

/** True when a Passed submission is final (appealed, or its challenge window is over). */
export function isFinalPass(sub, now) {
  return sub?.status === "Passed" && (sub.round2 !== null || Number(now) >= sub.challengeEnd);
}

/** Human label for a submission, closer to what a person reads than the enum. */
export function displayStatus(sub, state, now) {
  if (!sub) return "Unknown";
  if (sub.status === "Drawing") {
    const r = state?.rounds?.[sub.round1];
    if (r?.status === "Voting") return Number(now) > r.revealEnd ? "Awaiting tally" : "Voting";
    if (r?.status === "NoPool") return "No pool";
    return "Drawing";
  }
  if (sub.status === "Passed") return isFinalPass(sub, now) ? "Passed (final)" : "Passed (challenge open)";
  return sub.status;
}

/** Can the round be resolved now (by tally, tallyBaseline or tallyAppeal)? */
export function roundReady(r, now, drawTimeout = CONSTANTS.DRAW_TIMEOUT) {
  if (!r) return { ok: false, reason: "round unknown" };
  if (r.status === "NoPool") return { ok: true };
  if (r.status === "Voting") {
    if (Number(now) > r.revealEnd) return { ok: true };
    return { ok: false, reason: "reveal window still open", opensAt: r.revealEnd + 1 };
  }
  if (r.status === "Pending") {
    if (Number(now) > r.createdAt + drawTimeout) return { ok: true, note: "undrawn round resolves as NO_POOL" };
    return { ok: false, reason: "committee not drawn yet", opensAt: r.createdAt + drawTimeout + 1 };
  }
  return { ok: false, reason: `round already ${r.status.toLowerCase()}` };
}

function act(list, a) {
  list.push({ enabled: true, reason: "", value: 0n, ...a });
}

/**
 * Permissionless panel actions for one round: draw, reanchor, abandon. Every
 * one of these is offered to everyone.
 */
export function roundActions(r, ctx) {
  const out = [];
  if (!r || r.status !== "Pending") return out;
  const block = Number(ctx.blockNumber);
  const now = Number(ctx.now);
  const drawTimeout = ctx.drawTimeout ?? CONSTANTS.DRAW_TIMEOUT;
  const label = r.kind === "baseline" ? "baseline" : r.kind === "appeal" ? "appeal" : "submission";
  // `block` is the current head; a transaction sent now lands in block + 1.
  // draw needs anchor < block+1 <= anchor+256; reanchor needs block+1 > anchor+256.
  const next = block + 1;
  if (next > r.anchorBlock + CONSTANTS.BLOCKHASH_WINDOW) {
    act(out, { key: `reanchor:${r.roundId}`, label: `Reanchor ${label} round`, who: "anyone", target: "panel", fn: "reanchor", args: [BigInt(r.roundId)] });
  } else {
    const snap = r.snapshot;
    const due = next > r.anchorBlock;
    act(out, {
      key: `draw:${r.roundId}`, label: `Draw ${label} committee`, who: "anyone", target: "panel", fn: "draw",
      args: [BigInt(r.roundId), snap?.addrs ?? [], snap?.free ?? [], snap?.ops ?? []],
      enabled: due && Boolean(snap),
      reason: !due ? `anchor block ${r.anchorBlock} not mined yet` : snap ? "" : "draw snapshot event not indexed yet",
    });
  }
  const abandonAt = r.createdAt + drawTimeout + 1;
  act(out, {
    key: `abandon:${r.roundId}`, label: `Abandon undrawn ${label} round`, who: "anyone", target: "panel", fn: "abandon", args: [BigInt(r.roundId)],
    enabled: now >= abandonAt, reason: now >= abandonAt ? "" : "draw timeout not reached", opensAt: abandonAt,
  });
  return out;
}

/**
 * Roles of an account on a job: controller, payer, refundTo, provider (of any
 * submission), member (of any of the job's rounds).
 */
export function rolesOf(state, jobId, account) {
  const j = state.jobs[String(jobId)];
  const me = lc(account);
  const roles = new Set();
  if (!j || !me) return roles;
  if (lc(j.controller) === me) roles.add("controller");
  if (lc(j.payer) === me) roles.add("payer");
  if (lc(j.refundTo) === me) roles.add("refundTo");
  for (const id of j.subs) if (lc(state.subs[id]?.provider) === me) roles.add("provider");
  for (const r of roundsOfJob(state, jobId)) if (r.members.some((m) => lc(m) === me)) roles.add("member");
  return roles;
}

/** Rounds that belong to a job (baseline, submission and appeal), in id order. */
export function roundsOfJob(state, jobId) {
  return Object.values(state.rounds)
    .filter((r) => r.jobId === String(jobId))
    .sort((x, y) => Number(BigInt(x.roundId) - BigInt(y.roundId)));
}

/**
 * The action table for one job, for one account at one chain time.
 * Permissionless actions are always listed (enabled or with the reason they
 * are not yet due). Role actions are listed only for the account holding
 * the role. Each entry: {key, label, who, target, fn, args, value, enabled,
 * reason, opensAt?, closesAt?, needs?, subId?}. `target: "local"` marks a
 * browser-only action (decrypting the patch).
 * @param {ReturnType<typeof foldEvents>} state
 * @param {string|number|bigint} jobId
 * @param {{ account?: string, now: number, blockNumber: number|bigint, drawTimeout?: number }} ctx
 */
export function jobActions(state, jobId, ctx) {
  const j = state.jobs[String(jobId)];
  if (!j) return [];
  const out = [];
  const now = Number(ctx.now);
  const me = lc(ctx.account);
  const roles = rolesOf(state, jobId, ctx.account);
  const isController = roles.has("controller");
  const drawTimeout = ctx.drawTimeout ?? CONSTANTS.DRAW_TIMEOUT;
  const id = BigInt(j.jobId);
  const hidden = j.hiddenTestsHash && j.hiddenTestsHash !== ZERO_HASH;

  // Baseline round.
  if (j.status === "Baseline") {
    const r = state.rounds[j.baselineRound];
    out.push(...roundActions(r, ctx));
    const ready = roundReady(r, now, drawTimeout);
    act(out, {
      key: "tallyBaseline", label: "Tally baseline", who: "anyone", target: "escrow", fn: "tallyBaseline", args: [id],
      enabled: ready.ok, reason: ready.ok ? (ready.note ?? "") : ready.reason, opensAt: ready.opensAt,
    });
  }

  // Hidden test sharing: controller, on every drawn round still in its commit window.
  if (hidden && isController) {
    for (const r of roundsOfJob(state, jobId)) {
      if (r.status !== "Voting") continue;
      const open = now <= r.commitEnd;
      act(out, {
        key: `shareTests:${r.roundId}`, label: `Share hidden tests with ${r.kind} round ${r.roundId}`, who: "controller",
        target: "escrow", fn: "shareTests", args: [BigInt(r.roundId)], needs: "testsSecret",
        enabled: open, reason: open ? (r.testsShared ? "already shared once; sharing again is allowed" : "") : "commit window closed",
        closesAt: r.commitEnd,
      });
    }
  }

  if (j.status === "Open") {
    const live = j.liveSubs ?? 0;
    if (isController && !j.cancelAt)
      act(out, { key: "requestCancel", label: "Request cancel (48h cooldown)", who: "controller", target: "escrow", fn: "requestCancel", args: [id] });
    if (j.cancelAt) {
      const ok = now >= j.cancelAt && live === 0;
      act(out, {
        key: "finalizeCancel", label: "Finalize cancel", who: "anyone", target: "escrow", fn: "finalizeCancel", args: [id], enabled: ok,
        reason: ok ? "" : now < j.cancelAt ? "cooldown running" : `${live} live submission(s)`, opensAt: j.cancelAt,
      });
    }
    const exp = now >= j.deadline && live === 0;
    act(out, {
      key: "refundExpired", label: "Refund expired job", who: "anyone", target: "escrow", fn: "refundExpired", args: [id], enabled: exp,
      reason: exp ? "" : now < j.deadline ? "deadline not reached" : `${live} live submission(s)`, opensAt: j.deadline,
    });
  }

  if (["Completed", "Cancelled", "Expired"].includes(j.status) && hidden && !j.testsSettled) {
    const end = j.completedAt + CONSTANTS.HIDDEN_REVEAL_WINDOW;
    if (isController && now <= end)
      act(out, {
        key: "revealHiddenTests", label: "Reveal hidden tests", who: "controller", target: "escrow", fn: "revealHiddenTests",
        args: [id], needs: "testsSecret", closesAt: end,
      });
    act(out, {
      key: "forfeitTestsBond", label: "Forfeit tests bond to the provider", who: "anyone", target: "escrow", fn: "forfeitTestsBond", args: [id],
      enabled: now > end, reason: now > end ? "" : "hidden test reveal window still open", opensAt: end + 1,
    });
  }

  // Submissions, in order. Claim priority: every earlier one must be terminal.
  const windows = claimWindows(state, jobId);
  let earlierLive = false;
  for (const sid of j.subs) {
    const sub = state.subs[sid];
    if (!sub) continue;
    const subId = BigInt(sid);
    const mine = lc(sub.provider) === me && me !== "";
    const r1 = state.rounds[sub.round1];
    const r2 = sub.round2 ? state.rounds[sub.round2] : null;

    if (sub.status === "Drawing") {
      out.push(...roundActions(r1, ctx).map((x) => ({ ...x, subId: sid })));
      const ready = roundReady(r1, now, drawTimeout);
      act(out, {
        key: `tally:${sid}`, label: `Tally submission ${sid}`, who: "anyone", target: "escrow", fn: "tally", args: [subId], subId: sid,
        enabled: ready.ok, reason: ready.ok ? (ready.note ?? "") : ready.reason, opensAt: ready.opensAt,
      });
    }
    if (mine) {
      for (const [n, r] of [[1, r1], [2, r2]]) {
        if (r?.status === "Voting" && now <= r.commitEnd)
          act(out, {
            key: `sealKey:${sid}:${n}`, label: `Seal patch key to round ${r.roundId} committee`, who: "provider", target: "escrow",
            fn: "sealKey", args: [subId, n], needs: "patchKey", subId: sid, closesAt: r.commitEnd,
          });
      }
    }
    if (sub.status === "Passed" && !sub.round2 && j.status === "Open" && isController) {
      const open = now < sub.challengeEnd;
      act(out, {
        key: `appeal:${sid}`, label: `Appeal PASS of submission ${sid}`, who: "controller", target: "escrow", fn: "appeal", args: [subId], subId: sid,
        value: j.verifierFee * BigInt(CONSTANTS.APPEAL_N) + j.appealBond, enabled: open, reason: open ? "" : "challenge window closed", closesAt: sub.challengeEnd,
      });
    }
    if (sub.status === "Failed" && !sub.round2 && j.status === "Open" && mine) {
      const open = now < sub.challengeEnd;
      act(out, {
        key: `appeal:${sid}`, label: `Appeal FAIL of submission ${sid}`, who: "provider", target: "escrow", fn: "appeal", args: [subId], subId: sid,
        value: j.verifierFee * BigInt(CONSTANTS.APPEAL_N) + j.appealBond, enabled: open, reason: open ? "" : "appeal window closed", closesAt: sub.challengeEnd,
      });
    }
    if (sub.status === "Appealed") {
      out.push(...roundActions(r2, ctx).map((x) => ({ ...x, subId: sid })));
      const ready = roundReady(r2, now, drawTimeout);
      act(out, {
        key: `tallyAppeal:${sid}`, label: `Tally appeal of submission ${sid}`, who: "anyone", target: "escrow", fn: "tallyAppeal", args: [subId], subId: sid,
        enabled: ready.ok, reason: ready.ok ? (ready.note ?? "") : ready.reason, opensAt: ready.opensAt,
      });
    }
    if (sub.status === "Failed") {
      const ok = now >= sub.challengeEnd;
      act(out, {
        key: `finalizeFail:${sid}`, label: `Finalize FAIL of submission ${sid}`, who: "anyone", target: "escrow", fn: "finalizeFail", args: [subId], subId: sid,
        enabled: ok, reason: ok ? "" : "appeal window still open", opensAt: sub.challengeEnd,
      });
    }
    if (sub.status === "Passed") {
      const final = isFinalPass(sub, now);
      // The escrow's window (dapp-decentral-r2-01): only the head of the
      // claim queue can claim or lapse, until max(claimDeadline, scanAt + claim).
      const claimBy = windows[sid]?.claimBy ?? sub.claimDeadline;
      if (mine) {
        let reason = "";
        if (j.status !== "Open") reason = "job is no longer open";
        else if (!final) reason = "challenge window still open";
        else if (earlierLive) reason = "an earlier submission is still live (claim priority)";
        else if (now > claimBy) reason = "claim window over";
        act(out, {
          key: `claim:${sid}`, label: `Claim reward for submission ${sid}`, who: "provider", target: "escrow", fn: "claim", args: [subId], subId: sid,
          needs: "patchKey", enabled: reason === "", reason, opensAt: sub.round2 ? undefined : sub.challengeEnd, closesAt: claimBy,
        });
      }
      let lapseReason = "";
      if (j.status === "Open") {
        if (earlierLive) lapseReason = "an earlier submission is still live (claim priority)";
        else if (now <= claimBy) lapseReason = "claim window not over";
      }
      act(out, {
        key: `reopenUnclaimed:${sid}`, label: `Close unclaimed submission ${sid}`, who: "anyone", target: "escrow", fn: "reopenUnclaimed", args: [subId], subId: sid,
        enabled: lapseReason === "", reason: lapseReason, opensAt: claimBy + 1,
      });
    }
    if (sub.status === "Claimed" && sub.key)
      act(out, { key: `decrypt:${sid}`, label: `Decrypt patch of submission ${sid}`, who: "anyone", target: "local", fn: "decryptPatch", args: [sid], subId: sid });
    if (!TERMINAL_SUB.has(sub.status)) earlierLive = true;
  }
  return out;
}

/**
 * Claim windows of a job's submissions as PassEscrow computes them: for each
 * submission, whether it is the head of the claim-priority queue (every
 * earlier submission terminal) and claimBy = max(claimDeadline, the latest
 * terminal time among earlier submissions + windows.claim).
 * @returns {Record<string, { isHead: boolean, claimBy: number }>}
 */
export function claimWindows(state, jobId) {
  const j = state.jobs[String(jobId)];
  const out = {};
  if (!j) return out;
  let scanAt = 0;
  let earlierLive = false;
  for (const sid of j.subs) {
    const sub = state.subs[sid];
    if (!sub) continue;
    const terminal = TERMINAL_SUB.has(sub.status);
    out[sid] = { isHead: !earlierLive && !terminal, claimBy: Math.max(sub.claimDeadline ?? 0, scanAt + j.windows.claim) };
    if (!terminal) earlierLive = true;
    else if (!earlierLive) scanAt = Math.max(scanAt, sub.doneAt ?? 0);
  }
  return out;
}

/** Summary used by the job feed cards. */
export function jobSummary(state, jobId, now) {
  const j = state.jobs[String(jobId)];
  if (!j) return null;
  const subs = j.subs.map((id) => state.subs[id]).filter(Boolean);
  const r = state.rounds[j.baselineRound];
  let baseline = "pending draw";
  if (j.baselineOutcome !== null) baseline = OUTCOME_LABEL[j.baselineOutcome];
  else if (r?.status === "Voting") baseline = Number(now) > r.revealEnd ? "awaiting tally" : "voting";
  else if (r?.status === "NoPool") baseline = "no pool";
  return {
    jobId: j.jobId,
    status: j.status,
    reward: j.reward,
    fees: j.verifierFee * BigInt(CONSTANTS.COMMITTEE_N),
    claimBond: j.claimBond,
    liveSubs: j.liveSubs ?? 0,
    totalSubs: subs.length,
    baseline,
    deadline: j.deadline,
    hidden: j.hiddenTestsHash !== ZERO_HASH,
  };
}

/**
 * Filter and sort the feed. filters: {status: "all"|JobStatus, min, max (base
 * units, bigint or decimal string), deadline: "any"|"open"|"24h"|"7d"}.
 */
export function filterJobs(state, filters = {}, now = 0) {
  const min = filters.min !== undefined && filters.min !== "" ? BigInt(filters.min) : null;
  const max = filters.max !== undefined && filters.max !== "" ? BigInt(filters.max) : null;
  const n = Number(now);
  return Object.values(state.jobs)
    .filter((j) => !filters.status || filters.status === "all" || j.status === filters.status)
    .filter((j) => min === null || j.reward >= min)
    .filter((j) => max === null || j.reward <= max)
    .filter((j) => {
      switch (filters.deadline) {
        case "open":
          return j.deadline > n;
        case "24h":
          return j.deadline > n && j.deadline <= n + 86400;
        case "7d":
          return j.deadline > n && j.deadline <= n + 7 * 86400;
        default:
          return true;
      }
    })
    .sort((a, b) => Number(BigInt(b.jobId) - BigInt(a.jobId)));
}

/** Pool view for the verifiers page: listed verifiers, stake, project-operated count. */
export function poolSummary(state, { minPool = 0, projectOperated = new Set() } = {}) {
  const listed = Object.values(state.members).filter((m) => m.listed);
  const ops = new Set(listed.map((m) => lc(m.operatorId ?? m.address)));
  const total = listed.reduce((t, m) => t + m.stake, 0n);
  const project = listed.filter((m) => projectOperated.has(lc(m.address))).length;
  return {
    verifiers: listed.sort((a, b) => (b.stake > a.stake ? 1 : b.stake < a.stake ? -1 : 0)),
    count: listed.length,
    distinctOperators: ops.size,
    minPool: Number(minPool),
    meetsMinPool: ops.size >= Number(minPool),
    totalStake: total,
    projectOperated: project,
  };
}

/** Ledger events about one address (provider or verifier) or its operator (buyer). */
export function historyOf(state, address) {
  const me = lc(address);
  const op = me ? `0x${"0".repeat(24)}${me.slice(2)}` : "";
  return state.ledger.filter((e) => {
    const a = e.args ?? {};
    return lc(a.provider) === me || lc(a.verifier) === me || lc(a.buyerOperator) === op;
  });
}
