// Reference verifier worker. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Watches Drawn events that include this verifier and processes its rounds in
// order (spec, Sdk and worker spec, verifier.mjs):
//   1. fetch the terms by termsCID, check they hash to the onchain termsHash and
//      match the onchain job (asset, amounts, hidden hash, deadline, windows);
//   2. for a submission round, open this member's KeySealed envelope to get K,
//      check keccak256(K) == keyCommit, fetch the ciphertext by patchCID, check
//      sha256 == ciphertextHash and decrypt. A ciphertext that does not match
//      its hash or does not decrypt under the committed K is a FAIL (anyone
//      holding K can check it). A missing or wrong K, or a patch that cannot
//      be fetched by the margin, is the provider's input fault: FLAKY in
//      round 1 and in the provider's own appeal, FAIL in a buyer's appeal
//      (inputFaultVerdict). So an honest round-1 FAIL always means "had the
//      patch and it failed", which makes a later FAIL->PASS overturn provable
//      (README Review fixes round 2);
//   3. open this member's TestsShared envelope when the job commits to hidden
//      tests (missing or mismatched bundle: the runner votes PASS_PUBLIC_ONLY);
//   4. run the runner with a deadline just before commitEnd (reaching it is
//      FLAKY, or FAIL in a buyer's appeal), pin the logs, compute resultHash,
//      JOURNAL the verdict and salt, then commitVote before commitEnd and
//      revealVote after commitEnd. Evaluations run in the background, so one
//      long run never holds up the commits and reveals of other rounds;
//   5. opportunistically run the keeper pass (draw, reanchor, abandon, tally*,
//      finalizeFail, reopenUnclaimed, refundExpired, ...).
// If the terms cannot be fetched or do not match by the wait margin, the
// verifier votes FLAKY (reason terms_unavailable): a baseline then ends as
// BadJob (the buyer's fault, refunded and recorded) and a submission as
// Inconclusive. It does not abstain, because abstaining costs the member its
// whole seat lock for a fault the buyer controls (README Deviations,
// "Unusable terms vote FLAKY").
// In an appeal round against a PASS_PUBLIC_ONLY verdict the verifier uses the
// hidden bundle only if the buyer shared it to round 1 before round 1's
// commit end (a TestsShared event for round 1 in a block at or before that
// time). A buyer that withheld the bundle in round 1 cannot contest on
// hidden-test grounds, and a round-1 majority cannot dodge a delivered bundle
// by claiming it was missing (appealUsesBundle, README Review fixes round 2).
//
// CLI: node protocol/workers/verifier.mjs --network <json> --key-env VERIFIER_KEY --store <dir|kubo-url>
//        [--journal <dir>] [--register-stake <wei>] [--runner docker|local --unsafe-local-runner]
//        [--interval-ms 2000] [--no-keeper]
// The default runner is runner-docker. runner-local runs poster and provider
// code unsandboxed next to the key, so it needs --unsafe-local-runner.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, keccak256, zeroHash } from "viem";
import { checkTermsMatchJob, parseTermsBytes, validateTerms } from "../sdk/terms.mjs";
import { ciphertextHash, decryptPatch, deriveEncKey, openSealed } from "../sdk/seal.mjs";
import { commitHash, newSalt, resultHash, VERDICT, VERDICT_NAME } from "../sdk/verdict.mjs";
import { Journal } from "./lib/journal.mjs";
import { LogFollower, loop } from "./lib/wake.mjs";
import { createSender } from "./lib/tx.mjs";
import { decodeShare } from "./lib/hidden.mjs";
import {
  accountFromKeyEnv, assertLocalChain, chainNow, contractHandles, loadAbis, loadNetwork, makeClients, makeLogger,
  openStore, parseArgs, runCli, UsageError,
} from "./lib/context.mjs";
import { KEEPER_FUNCTIONS, KeeperState, keeperPass, ROUND } from "./keeper.mjs";
import runnerLocal from "./runner-local.mjs";

const BASELINE_SUBREF_BASE = (1n << 128n) - 1n;
const MAX_LOG_BYTES = 512 * 1024;

/** Functions a verifier may call (its tx policy). */
export function verifierAllow(c) {
  return {
    [c.panel.address.toLowerCase()]: ["commitVote", "revealVote", ...KEEPER_FUNCTIONS.panel],
    [c.escrow.address.toLowerCase()]: [...KEEPER_FUNCTIONS.escrow],
    [c.registry.address.toLowerCase()]: ["register", "setKey", "addStake"],
  };
}

/**
 * True for an appeal round (round 2) of a submission whose round-1 verdict
 * is PASS_PUBLIC_ONLY: such a round is judged without the hidden bundle.
 * @param {{ round2: bigint|number, verdict: number }} sub escrow sub() view
 */
export function isAppealOfPublicOnly(sub, roundId) {
  return BigInt(sub.round2) !== 0n && BigInt(sub.round2) === BigInt(roundId) && Number(sub.verdict) === VERDICT.PASS_PUBLIC_ONLY;
}

/**
 * True when the hidden bundle may be used in round `roundId` of `sub`: always
 * in round 1; in an appeal of PASS_PUBLIC_ONLY only when the buyer shared the
 * bundle to round 1 before round 1's commit end.
 * @param {{ round2: bigint|number, verdict: number }} sub
 * @param {bigint|number} roundId
 * @param {{ round1ShareTimes?: (bigint|number)[], round1CommitEnd?: bigint|number }} r1
 */
export function appealUsesBundle(sub, roundId, { round1ShareTimes = [], round1CommitEnd = 0n } = {}) {
  if (!isAppealOfPublicOnly(sub, roundId)) return true;
  return round1ShareTimes.some((t) => BigInt(t) <= BigInt(round1CommitEnd));
}

/**
 * The vote for a provider input fault (no or wrong key envelope, patch not
 * fetchable, deadline reached): FAIL in an appeal the buyer brought against a
 * pass (the provider is the defendant and must deliver), FLAKY otherwise
 * (round 1 or the provider's own appeal), so the fault never turns into a
 * FAIL that an appeal could later overturn.
 * @param {{ round2: bigint|number, appellant: string, provider: string }} sub
 */
export function inputFaultVerdict(sub, roundId) {
  const buyerAppeal = BigInt(sub.round2) !== 0n && BigInt(sub.round2) === BigInt(roundId) &&
    getAddress(sub.appellant) !== getAddress(sub.provider);
  return buyerAppeal ? VERDICT.FAIL : VERDICT.FLAKY;
}

/** Seconds before commitEnd at which a running evaluation is cut off. */
export const COMMIT_MARGIN_SEC = 30;

/** The vote for terms that cannot be fetched or do not match by the margin. */
export function unusableTermsResult() {
  return { verdict: VERDICT.FLAKY, reason: "terms_unavailable", runs: [], logs: "# no test run: terms_unavailable" };
}

/**
 * Open a TestsShared payload into {bytes, salt}. A store or network error is
 * treated like a missing patch ciphertext: {wait:true} until the margin is
 * reached, then missing. A malformed share or an undecryptable bundle is
 * definite and counts as missing at once. Missing => {bundle:null}.
 * @param {Uint8Array} payload
 * @param {{ store: { get: (cid: string) => Promise<Uint8Array> }, marginReached: boolean, log?: (m: string) => void }} o
 * @returns {Promise<{ wait?: true, bundle?: { bytes: Uint8Array, salt: string } | null }>}
 */
export async function openHiddenShare(payload, { store, marginReached, log = () => {} }) {
  let share;
  try {
    share = decodeShare(payload);
  } catch (e) {
    log(`hidden share malformed (${e.message}); counts as missing`);
    return { bundle: null };
  }
  let ct;
  try {
    ct = await store.get(share.cid);
  } catch (e) {
    if (!marginReached) return { wait: true };
    log(`hidden bundle unavailable (${e.message}); counts as missing`);
    return { bundle: null };
  }
  try {
    return { bundle: { bytes: decryptPatch(share.key, ct), salt: share.salt } };
  } catch (e) {
    log(`hidden bundle undecryptable (${e.message}); counts as missing`);
    return { bundle: null };
  }
}

/**
 * Create a verifier (no loop). See startVerifier.
 * @param {{ network: any, account?: any, privateKey?: string, walletClient?: any, publicClient?: any, store: any,
 *   runner?: { run: Function }, journalDir?: string|null, abis?: any, keeper?: boolean, waitMarginSec?: number,
 *   encSecretKey?: Uint8Array, log?: (m: string) => void, cursorFile?: string }} o
 */
export async function createVerifier(o) {
  const abis = await loadAbis(o.abis);
  const network = o.network;
  let account = o.account;
  if (!account && o.privateKey) account = (await import("viem/accounts")).privateKeyToAccount(o.privateKey);
  const { publicClient, walletClient } = makeClients({ network, account, publicClient: o.publicClient, walletClient: o.walletClient });
  if (!walletClient) throw new Error("verifier needs an account or walletClient");
  const me = getAddress(walletClient.account.address);
  const c = contractHandles(network, abis);
  const store = openStore(o.store);
  const runner = o.runner ?? runnerLocal;
  const log = o.log ?? makeLogger(`verifier ${me.slice(0, 8)}`);
  const journal = new Journal(o.journalDir ?? null, { chainId: network.chainId, escrow: c.escrow.address });
  const sender = createSender({
    publicClient,
    walletClient,
    policy: { chainId: Number(network.chainId), allow: verifierAllow(c), maxValue: o.maxStakeValue ?? 10n ** 24n },
    log,
  });
  const follower = new LogFollower({ client: publicClient, network, abis, roles: ["escrow", "panel"], cursorFile: o.cursorFile });
  const keeperState = new KeeperState();
  const read = (h, functionName, args = []) => publicClient.readContract({ address: h.address, abi: h.abi, functionName, args });

  // X25519 key: derived from a wallet signature (sdk deriveEncKey) unless given.
  let enc = null;
  const encKeys = async () => {
    if (enc) return enc;
    if (o.encSecretKey) {
      const { encKeyPairFromSeed } = await import("../sdk/seal.mjs");
      enc = encKeyPairFromSeed(o.encSecretKey);
    } else enc = await deriveEncKey((message) => walletClient.signMessage({ account: walletClient.account, message }));
    return enc;
  };

  const rounds = new Map(); // roundId string -> { members, done }
  const termsCache = new Map(); // jobId string -> terms
  const waitMargin = BigInt(o.waitMarginSec ?? 300);

  /** Register (or fix the encryption key of) this verifier. Idempotent. */
  async function ensureRegistered({ stake, metaCID = "" } = {}) {
    const { encKey } = await encKeys();
    const m = await read(c.registry, "member", [me]);
    if (Number(m[0]) === 0) {
      if (!stake) throw new Error("not registered: pass a stake");
      await sender.send({ ...c.registry, functionName: "register", args: [2, encKey, metaCID, 0n], value: BigInt(stake) });
      log(`registered as verifier with stake ${stake}`);
    } else if (m[1].toLowerCase() !== encKey.toLowerCase()) {
      await sender.send({ ...c.registry, functionName: "setKey", args: [encKey] });
      log("updated encryption key");
    }
    return encKey;
  }

  async function termsFor(jobId) {
    const key = String(jobId);
    if (termsCache.has(key)) return termsCache.get(key);
    if (o.termsLoader) return o.termsLoader(jobId); // tests only
    const posted = follower.find("JobPosted", (a) => a.jobId === BigInt(jobId))[0];
    if (!posted) throw new Error(`no JobPosted event for job ${jobId}`);
    const job = await read(c.escrow, "job", [BigInt(jobId)]);
    const bytes = await store.get(posted.args.termsCID);
    const terms = parseTermsBytes(bytes, job.termsHash);
    const v = validateTerms(terms);
    if (!v.valid) throw new Error(`terms invalid: ${v.errors.join("; ")}`);
    checkTermsMatchJob(
      terms,
      { ...job, windows: job.w },
      { chainId: network.chainId, escrow: c.escrow.address, asset: network.asset?.address ?? "0x0000000000000000000000000000000000000000" },
    );
    termsCache.set(key, terms);
    return terms;
  }

  function myEnvelope(envelopes, index, secretKey) {
    const order = [index, ...envelopes.map((_, i) => i).filter((i) => i !== index)];
    for (const i of order) {
      if (!envelopes[i]) continue;
      try {
        const out = openSealed(secretKey, envelopes[i]);
        if (out) return out;
      } catch {
        /* malformed envelope */
      }
    }
    return null;
  }

  /**
   * Decide this member's verdict for a round. Returns null to wait (inputs may
   * still arrive before the margin before commitEnd), or {abstain} when the
   * verifier cannot judge.
   */
  async function evaluate(roundId, members, commitEnd, now) {
    const marginReached = now + waitMargin >= commitEnd;
    const jobId = await read(c.escrow, "roundJob", [roundId]);
    const params = await read(c.panel, "roundParams", [roundId]);
    const subRef = BigInt(params[0]);
    const baseline = subRef > BASELINE_SUBREF_BASE;
    let terms;
    try {
      terms = await termsFor(jobId);
    } catch (e) {
      if (!marginReached) return null;
      log(`round ${roundId}: terms unavailable or mismatched (${e.message}); voting FLAKY`);
      return finishEval(roundId, unusableTermsResult());
    }
    const { secretKey } = await encKeys();
    const index = members.findIndex((m) => getAddress(m) === me);
    const direct = (reason, verdict = VERDICT.FAIL) => ({ verdict, reason, runs: [], logs: `# no test run: ${reason}` });
    // Wall-clock deadline for the runner: just before commitEnd.
    const deadline = Date.now() + Number(commitEnd - now - BigInt(COMMIT_MARGIN_SEC)) * 1000;
    let res;
    if (baseline) {
      res = await runner.run({ repoUrl: terms.repo.url, commit: terms.repo.commit, patch: null, terms, log, deadline });
    } else {
      const subId = subRef;
      const sub = await read(c.escrow, "sub", [subId]);
      const submitted = follower.find("Submitted", (a) => a.subId === subId)[0];
      const sealed = follower.find("KeySealed", (a) => a.subId === subId && a.roundId === BigInt(roundId));
      let patch = null;
      let K = null;
      for (const ev of sealed) {
        K = myEnvelope(ev.args.envelopes, index, secretKey);
        if (K) break;
      }
      if (!K && !marginReached) return null; // the provider may still seal
      let failure = null;
      if (!K) failure = "no_key_envelope";
      else if (K.length !== 32 || keccak256(K) !== sub.keyCommit) failure = "key_mismatch";
      else if (!submitted) failure = "no_submission_event";
      else {
        let ct = null;
        try {
          ct = await store.get(submitted.args.patchCID);
        } catch (e) {
          if (!marginReached) return null;
          failure = "patch_unavailable";
        }
        if (ct) {
          if (ciphertextHash(ct) !== sub.ciphertextHash) failure = "ciphertext_hash_mismatch";
          else {
            try {
              patch = new TextDecoder("utf-8", { fatal: true }).decode(decryptPatch(K, ct));
            } catch {
              failure = "undecryptable";
            }
          }
        }
      }
      if (failure) {
        // Only a ciphertext that fails its hash or its committed key is a
        // definite FAIL; the rest is the provider's input fault.
        const definite = failure === "ciphertext_hash_mismatch" || failure === "undecryptable";
        const verdict = definite ? VERDICT.FAIL : inputFaultVerdict(sub, roundId);
        log(`round ${roundId}: patch unusable (${failure}), voting ${VERDICT_NAME[verdict]}`);
        res = direct(failure, verdict);
      } else {
        let hiddenBundle = null;
        // An appeal against PASS_PUBLIC_ONLY uses the bundle only if it was
        // delivered to round 1 in time.
        let useBundle = true;
        if (isAppealOfPublicOnly(sub, roundId)) {
          const r1 = await read(c.panel, "roundInfo", [sub.round1]);
          const shares = follower.find("TestsShared", (a) => a.roundId === BigInt(sub.round1));
          const times = [];
          for (const ev of shares) times.push((await publicClient.getBlock({ blockNumber: ev.blockNumber })).timestamp);
          useBundle = appealUsesBundle(sub, roundId, { round1ShareTimes: times, round1CommitEnd: r1[3] });
          log(`round ${roundId}: appeal of a PASS_PUBLIC_ONLY verdict, hidden bundle ${useBundle ? "was delivered to round 1: used" : "was not delivered to round 1: ignored"}`);
        }
        if (BigInt(terms.hiddenTests?.hash ?? zeroHash) !== 0n && useBundle) {
          const shared = follower.find("TestsShared", (a) => a.roundId === BigInt(roundId));
          let payload = null;
          for (const ev of shared) {
            payload = myEnvelope(ev.args.envelopes, index, secretKey);
            if (payload) break;
          }
          if (!payload && !marginReached) return null; // the buyer may still share
          if (payload) {
            const got = await openHiddenShare(payload, { store, marginReached, log: (m) => log(`round ${roundId}: ${m}`) });
            if (got.wait) return null;
            hiddenBundle = got.bundle;
          }
        }
        res = await runner.run({ repoUrl: terms.repo.url, commit: terms.repo.commit, patch, terms, hiddenBundle, log, deadline });
        if (res.reason === "deadline") res = { ...res, verdict: inputFaultVerdict(sub, roundId) };
      }
    }
    return finishEval(roundId, res);
  }

  /** Pin the logs and build the journaled vote. */
  async function finishEval(roundId, res) {
    let logs = `# PassPay verifier ${me} round ${roundId}\n# verdict ${VERDICT_NAME[res.verdict]}${res.reason ? ` (${res.reason})` : ""}\n${res.logs ?? ""}`;
    if (logs.length > MAX_LOG_BYTES) logs = `${logs.slice(0, MAX_LOG_BYTES)}\n# [truncated]`;
    const logsCID = await store.put(new TextEncoder().encode(logs));
    const result = { verdict: res.verdict, runs: res.runs, logsCID };
    return { verdict: res.verdict, reason: res.reason ?? null, resultHash: resultHash(result), logsCID, salt: newSalt() };
  }

  async function processRound(roundId) {
    const st = rounds.get(String(roundId));
    const info = await read(c.panel, "roundInfo", [roundId]);
    const [status, , , commitEnd, revealEnd, members] = info;
    if (Number(status) !== ROUND.Voting) {
      st.done = Number(status) !== ROUND.Pending;
      return;
    }
    const { now } = await chainNow(publicClient);
    const v = await read(c.panel, "vote", [roundId, me]);
    const onchainCommit = v[0];
    if (v[3]) {
      st.done = true;
      return;
    }
    if (BigInt(onchainCommit) === 0n) {
      if (now > BigInt(commitEnd)) {
        log(`round ${roundId}: commit window missed`);
        st.done = true;
        return;
      }
      let prepared = await journal.get(roundId, "vote");
      if (!prepared) {
        // Evaluate in the background so a long run never blocks the
        // commits and reveals of other rounds (offchain-r2-03).
        if (st.evaluating) return;
        let ev = st.evaluated;
        st.evaluated = null;
        if (!ev) {
          const job = evaluate(roundId, members, BigInt(commitEnd), now)
            .then((x) => {
              st.evaluated = x;
            })
            .catch((e) => log(`round ${roundId}: evaluation failed: ${e.shortMessage ?? e.message}`))
            .finally(() => {
              st.evaluating = null;
              inflight.delete(job);
            });
          st.evaluating = job;
          inflight.add(job);
          return;
        }
        if (ev.abstain) {
          if (!st.abstained) log(`round ${roundId}: not voting: ${ev.abstain}`);
          st.abstained = true;
          return;
        }
        // Persist verdict and salt BEFORE committing (crash safety).
        prepared = await journal.once(roundId, "vote", () => ev);
        log(`round ${roundId}: verdict ${VERDICT_NAME[prepared.verdict]}${prepared.reason ? ` (${prepared.reason})` : ""}`);
      }
      const h = commitHash(roundId, me, prepared.verdict, prepared.resultHash, prepared.salt);
      const r = await sender.trySend({ ...c.panel, functionName: "commitVote", args: [BigInt(roundId), h] });
      if (r) await journal.once(roundId, "commit", () => ({ tx: r.transactionHash, commit: h }));
      return;
    }
    // Committed: reveal once the commit window closes.
    const prepared = await journal.get(roundId, "vote");
    if (!prepared) {
      log(`round ${roundId}: committed onchain but the journal has no salt; cannot reveal`);
      st.done = true;
      return;
    }
    const h = commitHash(roundId, me, prepared.verdict, prepared.resultHash, prepared.salt);
    if (h !== onchainCommit) {
      log(`round ${roundId}: onchain commit does not match the journal; cannot reveal`);
      st.done = true;
      return;
    }
    if (now > BigInt(revealEnd)) {
      log(`round ${roundId}: reveal window missed`);
      st.done = true;
      return;
    }
    if (now <= BigInt(commitEnd)) return;
    const r = await sender.trySend({
      ...c.panel,
      functionName: "revealVote",
      args: [BigInt(roundId), prepared.verdict, prepared.resultHash, prepared.salt],
    });
    if (r) {
      await journal.once(roundId, "reveal", () => ({ tx: r.transactionHash }));
      log(`round ${roundId}: revealed ${VERDICT_NAME[prepared.verdict]}`);
      st.done = true;
    }
  }

  const inflight = new Set();
  /** Wait for every background evaluation to settle. */
  async function idle() {
    while (inflight.size) await Promise.allSettled([...inflight]);
  }

  let busy = null;
  async function tickOnce() {
    const fresh = await follower.poll();
    for (const e of fresh) {
      if (e.eventName !== "Drawn") continue;
      if (!e.args.members.some((m) => getAddress(m) === me)) continue;
      const key = String(e.args.roundId);
      if (!rounds.has(key)) rounds.set(key, { roundId: e.args.roundId, members: e.args.members, done: false });
    }
    const pending = [...rounds.values()].filter((r) => !r.done).sort((a, b) => (a.roundId < b.roundId ? -1 : 1));
    for (const r of pending) await processRound(r.roundId);
    if (o.keeper !== false) await keeperPass({ publicClient, sender, c, events: follower.events, state: keeperState, log });
  }
  async function tick() {
    while (busy) await busy;
    busy = tickOnce();
    try {
      return await busy;
    } finally {
      busy = null;
    }
  }

  return { address: me, tick, idle, ensureRegistered, encKeys, log, journal, rounds };
}

/**
 * Start a verifier loop. Returns a stop handle.
 * @param {Parameters<typeof createVerifier>[0] & { intervalMs?: number, register?: { stake: bigint, metaCID?: string } }} o
 * @returns {Promise<{ address: string, tick: () => Promise<void>, stop: () => Promise<void>, verifier: any }>}
 */
export async function startVerifier(o) {
  const v = await createVerifier(o);
  if (o.register) await v.ensureRegistered(o.register);
  const handle = loop(v.tick, { intervalMs: o.intervalMs ?? 1000, onError: (e) => v.log(`error: ${e.shortMessage ?? e.message}`) });
  return { address: v.address, tick: v.tick, stop: handle.stop, verifier: v };
}

/**
 * The verifier CLI's runner: runner-docker by default. runner-local runs the
 * poster's and provider's code unsandboxed as the verifier's user, where it
 * can read the verifier key from /proc (offchain-r2-04), so it is refused
 * unless --unsafe-local-runner is given.
 */
export async function pickVerifierRunner(flags) {
  const name = flags.runner ?? "docker";
  if (name === "docker") return (await import("./runner-docker.mjs")).default;
  if (name !== "local") throw new UsageError("--runner must be docker or local");
  if (!flags["unsafe-local-runner"])
    throw new UsageError("--runner local runs untrusted code next to the verifier key; pass --unsafe-local-runner to accept that (TEST ONLY)");
  console.log("WARNING: runner-local is TEST ONLY (no sandbox, no network isolation). The verifier key is exposed to the code it runs.");
  return runnerLocal;
}

async function main(argv) {
  const { flags } = parseArgs(argv, { booleans: ["no-keeper", "unsafe-local-runner"] });
  const runner = await pickVerifierRunner(flags);
  if (runner.name === "runner-docker") {
    const d = (await import("./runner-docker.mjs")).dockerAvailable();
    if (!d.ok) throw new UsageError(`runner-docker unavailable (${d.reason}); refusing to vote without a sandbox`);
  }
  const network = loadNetwork(flags.network);
  const account = accountFromKeyEnv(flags["key-env"]);
  // The key now lives in the account object only. (Child processes never
  // see it: runners pass a stripped environment. /proc/<pid>/environ still
  // shows the initial environment, which is why runner-local needs
  // --unsafe-local-runner.)
  delete process.env[flags["key-env"]];
  const store = openStore(flags.store);
  const { publicClient } = makeClients({ network });
  assertLocalChain(await publicClient.getChainId());
  console.log("PassPay verifier. UNAUDITED / TESTNET ONLY. Local anvil only.");
  const v = await startVerifier({
    network,
    account,
    publicClient,
    store,
    runner,
    journalDir: flags.journal ?? path.resolve(".passpay/verifier-journal"),
    keeper: !flags["no-keeper"],
    intervalMs: Number(flags["interval-ms"] ?? 2000),
    ...(flags["register-stake"] ? { register: { stake: BigInt(flags["register-stake"]) } } : {}),
  });
  console.log(`verifier ${v.address} running`);
  const stop = async () => {
    await v.stop();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli(main);

