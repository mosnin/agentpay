// Reference provider worker. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Watches JobPosted and BaselineTallied (Open) events (spec, Sdk and worker
// spec, provider.mjs):
//   1. fetch and validate the terms (hash, schema, onchain job), apply the
//      policy (reward range, fee cap), clone the repo at the commit and call
//      solver.solve(terms, repoDir) for a unified diff; pre-run the public tests
//      with a sandboxed runner (runner-docker) and skip the job if they do
//      not pass. The setup and test argv are chosen by the job poster, so the
//      pre-run never uses runner-local (same uid, no sandbox: poster code
//      could read this process's key from /proc) unless the operator opts in
//      with policy.unsafeLocalPrerun / --unsafe-local-prerun (tests only);
//   2. encrypt the diff under a fresh K, pin the ciphertext, JOURNAL K, and
//      submit (paying 3 * verifierFee + claimBond);
//   3. on Drawn for its round, sealKey: K sealed to every member's registered
//      X25519 key, in committee order;
//   4. once the pass is final, claim(K), then withdraw (or withdrawToRelay when
//      policy.withdrawToRelay is set and the asset is ETH).
// It also runs the keeper pass opportunistically unless keeper:false.
//
// CLI: node protocol/workers/provider.mjs --network <json> --key-env PROVIDER_KEY --store <dir|kubo-url>
//        --fixture-patch <name> [--journal <dir>] [--register-stake <wei>] [--max-reward <wei>] [--no-prerun]
//        [--runner docker|local] [--unsafe-local-prerun]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, getAddress, hexToBytes } from "viem";
import { checkTermsMatchJob, parseTermsBytes, validateTerms } from "../sdk/terms.mjs";
import { ciphertextHash, encryptPatch, keyCommit, newKey, sealTo } from "../sdk/seal.mjs";
import { VERDICT } from "../sdk/verdict.mjs";
import { claimWindow } from "../sdk/contracts.mjs";
import { Journal } from "./lib/journal.mjs";
import { LogFollower, loop } from "./lib/wake.mjs";
import { createSender } from "./lib/tx.mjs";
import {
  accountFromKeyEnv, assertLocalChain, chainNow, contractHandles, loadAbis, loadNetwork, makeClients, makeLogger,
  openStore, parseArgs, runCli, UsageError,
} from "./lib/context.mjs";
import { JOB, KEEPER_FUNCTIONS, KeeperState, keeperPass, SUB } from "./keeper.mjs";
import runnerLocal, { execArgv, strippedEnv } from "./runner-local.mjs";

/** Functions a provider may call (its tx policy). */
export function providerAllow(c) {
  return {
    [c.escrow.address.toLowerCase()]: ["submit", "sealKey", "claim", "withdraw", "withdrawToRelay", "appeal", ...KEEPER_FUNCTIONS.escrow],
    [c.panel.address.toLowerCase()]: [...KEEPER_FUNCTIONS.panel],
    [c.registry.address.toLowerCase()]: ["register", "addStake", "setKey"],
  };
}

/** True when the runner executes commands on this host without a sandbox. */
export function isUnsandboxed(runner) {
  return !runner || runner === runnerLocal || runner.name === "runner-local";
}

/**
 * Whether the provider may pre-run the poster's setup and test argv. Never on
 * an unsandboxed runner unless policy.unsafeLocalPrerun is set explicitly.
 * @returns {{ ok: boolean, why?: string }}
 */
export function prerunAllowed(runner, policy = {}) {
  if (policy.prerun === false) return { ok: false, why: "pre-run disabled by policy" };
  if (isUnsandboxed(runner) && policy.unsafeLocalPrerun !== true)
    return { ok: false, why: "pre-run skipped: runner-local is unsandboxed and poster commands could read this process (use --runner docker)" };
  return { ok: true };
}

/** Clone `src` into a fresh temp dir at `commit` (no shell, stripped env). */
export async function checkoutRepo(src, commit) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-solve-"));
  const home = path.join(tmp, "home");
  fs.mkdirSync(home);
  const env = strippedEnv(home, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  const dir = path.join(tmp, "repo");
  let r = await execArgv(["git", "-c", "protocol.ext.allow=never", "clone", "--quiet", "--no-hardlinks", "--no-checkout", "--", src, dir], { cwd: tmp, env, timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`clone failed: ${r.stderr.trim()}`);
  r = await execArgv(["git", "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit], { cwd: dir, env, timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`checkout failed: ${r.stderr.trim()}`);
  return { dir, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

/**
 * @param {{ network: any, account?: any, walletClient?: any, publicClient?: any, store: any, solver: { solve: Function },
 *   runner?: { run: Function }, journalDir?: string|null, abis?: any, keeper?: boolean, log?: (m: string) => void,
 *   policy?: { minReward?: bigint, maxReward?: bigint, maxFees?: bigint, prerun?: boolean, withdraw?: boolean,
 *     withdrawToRelay?: boolean }, cursorFile?: string }} o
 */
export async function createProvider(o) {
  const abis = await loadAbis(o.abis);
  const network = o.network;
  const { publicClient, walletClient } = makeClients({ network, account: o.account, publicClient: o.publicClient, walletClient: o.walletClient });
  if (!walletClient) throw new Error("provider needs an account or walletClient");
  const me = getAddress(walletClient.account.address);
  const c = contractHandles(network, abis);
  const store = openStore(o.store);
  const runner = o.runner ?? runnerLocal;
  const policy = { prerun: true, withdraw: true, withdrawToRelay: false, ...(o.policy ?? {}) };
  const log = o.log ?? makeLogger(`provider ${me.slice(0, 8)}`);
  const journal = new Journal(o.journalDir ?? null, { chainId: network.chainId, escrow: c.escrow.address });
  const sender = createSender({
    publicClient,
    walletClient,
    policy: { chainId: Number(network.chainId), allow: providerAllow(c), maxValue: policy.maxValue ?? 10n ** 24n },
    log,
  });
  const follower = new LogFollower({ client: publicClient, network, abis, roles: ["escrow", "panel"], cursorFile: o.cursorFile });
  const keeperState = new KeeperState();
  const read = (h, functionName, args = []) => publicClient.readContract({ address: h.address, abi: h.abi, functionName, args });

  const considered = new Set(); // jobIds decided (skipped or submitted) in this process
  const finished = new Set(); // subIds fully handled
  const sealedRounds = new Set();

  async function ensureRegistered({ stake, metaCID = "" }) {
    const m = await read(c.registry, "member", [me]);
    if (Number(m[0]) !== 0) return;
    await sender.send({ ...c.registry, functionName: "register", args: [1, `0x${"00".repeat(32)}`, metaCID, 0n], value: BigInt(stake) });
    log(`registered as provider with stake ${stake}`);
  }

  async function attempt(jobId, posted) {
    const id = String(jobId);
    const job = await read(c.escrow, "job", [jobId]);
    if (Number(job.status) !== JOB.Open) {
      if (Number(job.status) !== JOB.Baseline) considered.add(id);
      return;
    }
    considered.add(id);
    // Already prepared (for example before a crash)? Then only make sure the submit happened.
    let prepared = await journal.get(`job:${id}`, "prepare");
    if (!prepared) {
      const { now } = await chainNow(publicClient);
      if (now >= BigInt(job.deadline)) return log(`job ${id}: past its deadline, skipped`);
      const reward = BigInt(job.reward);
      const cost = 3n * BigInt(job.verifierFee) + BigInt(job.claimBond);
      if (policy.minReward !== undefined && reward < BigInt(policy.minReward)) return log(`job ${id}: reward below policy, skipped`);
      if (policy.maxReward !== undefined && reward > BigInt(policy.maxReward)) return log(`job ${id}: reward above policy, skipped`);
      if (policy.maxFees !== undefined && cost > BigInt(policy.maxFees)) return log(`job ${id}: fees above policy, skipped`);
      let terms;
      try {
        terms = parseTermsBytes(await store.get(posted.args.termsCID), job.termsHash);
        const v = validateTerms(terms);
        if (!v.valid) throw new Error(v.errors.join("; "));
        checkTermsMatchJob(terms, { ...job, windows: job.w }, {
          chainId: network.chainId,
          escrow: c.escrow.address,
          asset: network.asset?.address ?? "0x0000000000000000000000000000000000000000",
        });
      } catch (e) {
        return log(`job ${id}: terms rejected (${e.message}), skipped`);
      }
      const co = await checkoutRepo(terms.repo.url, terms.repo.commit);
      let diff;
      try {
        diff = await o.solver.solve(terms, co.dir);
      } finally {
        co.cleanup();
      }
      if (!diff) return log(`job ${id}: solver declined`);
      const pr = prerunAllowed(runner, policy);
      if (!pr.ok) log(`job ${id}: ${pr.why}`);
      else {
        const pre = await runner.run({ repoUrl: terms.repo.url, commit: terms.repo.commit, patch: diff, terms, log });
        if (pre.verdict !== VERDICT.PASS && pre.verdict !== VERDICT.PASS_PUBLIC_ONLY)
          return log(`job ${id}: pre-run ${pre.verdictName}${pre.reason ? ` (${pre.reason})` : ""}, not submitting`);
      }
      // K is journaled before anything is submitted, so a crash cannot lose it.
      prepared = await journal.once(`job:${id}`, "prepare", async () => {
        const K = newKey();
        const { ciphertext } = encryptPatch(K, new TextEncoder().encode(diff));
        const cid = await store.put(ciphertext);
        return { key: bytesToHex(K), cid, ciphertextHash: ciphertextHash(ciphertext), keyCommit: keyCommit(K) };
      });
    }
    const already = follower.find("Submitted", (a) => a.jobId === BigInt(jobId) && getAddress(a.provider) === me && a.keyCommit === prepared.keyCommit);
    if (already.length) return;
    const value = 3n * BigInt(job.verifierFee) + BigInt(job.claimBond);
    const r = await sender.trySend({
      ...c.escrow,
      functionName: "submit",
      args: [BigInt(jobId), prepared.ciphertextHash, prepared.keyCommit, prepared.cid],
      value,
    });
    if (r) log(`job ${id}: submitted ${prepared.cid}`);
    else considered.delete(id); // retry on the next tick
  }

  async function keyFor(subId) {
    const ev = follower.find("Submitted", (a) => a.subId === BigInt(subId))[0];
    if (!ev) return null;
    const prep = await journal.get(`job:${ev.args.jobId}`, "prepare");
    if (!prep || prep.keyCommit !== ev.args.keyCommit) return null;
    return hexToBytes(prep.key);
  }

  async function sealFor(subId, roundNo, roundId) {
    const tag = `${subId}:${roundId}`;
    if (sealedRounds.has(tag)) return;
    const drawn = follower.find("Drawn", (a) => a.roundId === BigInt(roundId))[0];
    if (!drawn) return;
    if (follower.find("KeySealed", (a) => a.subId === BigInt(subId) && a.roundId === BigInt(roundId)).length) {
      sealedRounds.add(tag);
      return;
    }
    const K = await keyFor(subId);
    if (!K) return log(`sub ${subId}: no journaled key, cannot seal`);
    const envelopes = [];
    for (const m of drawn.args.members) {
      const pub = await read(c.registry, "encKey", [m]);
      envelopes.push(BigInt(pub) === 0n ? "0x" : bytesToHex(sealTo(pub, K)));
    }
    const r = await sender.trySend({ ...c.escrow, functionName: "sealKey", args: [BigInt(subId), roundNo, envelopes] });
    if (r) {
      sealedRounds.add(tag);
      log(`sub ${subId}: sealed K to ${envelopes.length} members of round ${roundId}`);
    }
  }

  async function withdrawOwed() {
    const owed = await read(c.escrow, "owed", [me]);
    if (BigInt(owed) === 0n) return;
    if (policy.withdrawToRelay) {
      const r = await sender.trySend({ ...c.escrow, functionName: "withdrawToRelay", args: [] });
      if (r) return log(`withdrawToRelay ${owed}`);
    }
    const r = await sender.trySend({ ...c.escrow, functionName: "withdraw", args: [me] });
    if (r) log(`withdrew ${owed}`);
  }

  async function handleSub(subId) {
    const key = String(subId);
    if (finished.has(key)) return;
    const s = await read(c.escrow, "sub", [subId]);
    const st = Number(s.status);
    if (st === SUB.Drawing || st === SUB.Voting) await sealFor(subId, 1, s.round1);
    else if (st === SUB.Appealed) await sealFor(subId, 2, s.round2);
    else if (st === SUB.Passed) {
      const final = await read(c.escrow, "isFinalPass", [subId]);
      const { now } = await chainNow(publicClient);
      // The escrow's window: head of the queue and max(claimDeadline,
      // scanAt + claim window) (dapp-decentral-r2-01).
      const win = final ? await claimWindow(publicClient, c.escrow, subId) : null;
      if (final && win.isHead && now <= win.claimBy) {
        const K = await keyFor(subId);
        if (!K) return log(`sub ${subId}: final pass but no journaled key`);
        const r = await sender.trySend({ ...c.escrow, functionName: "claim", args: [BigInt(subId), bytesToHex(K)] });
        if (r) {
          log(`sub ${subId}: claimed`);
          if (policy.withdraw) await withdrawOwed();
        }
      }
    } else if (st >= SUB.Claimed) {
      finished.add(key);
      if (policy.withdraw) await withdrawOwed();
    }
  }

  let busy = null;
  async function tickOnce() {
    await follower.poll();
    for (const e of follower.events) {
      if (e.eventName !== "JobPosted") continue;
      if (considered.has(String(e.args.jobId))) continue;
      await attempt(e.args.jobId, e);
    }
    for (const e of follower.events) {
      if (e.eventName !== "Submitted" || getAddress(e.args.provider) !== me) continue;
      await handleSub(e.args.subId);
    }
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
  return { address: me, tick, ensureRegistered, withdrawOwed, log, journal };
}

/**
 * Start a provider loop. Returns a stop handle.
 * @param {Parameters<typeof createProvider>[0] & { intervalMs?: number, register?: { stake: bigint, metaCID?: string } }} o
 */
export async function startProvider(o) {
  const p = await createProvider(o);
  if (o.register) await p.ensureRegistered(o.register);
  const handle = loop(p.tick, { intervalMs: o.intervalMs ?? 1000, onError: (e) => p.log(`error: ${e.shortMessage ?? e.message}`) });
  return { address: p.address, tick: p.tick, stop: handle.stop, provider: p };
}

async function main(argv) {
  const { flags } = parseArgs(argv, { booleans: ["no-prerun", "no-keeper", "withdraw-to-relay", "unsafe-local-prerun"] });
  const network = loadNetwork(flags.network);
  const account = accountFromKeyEnv(flags["key-env"]);
  const store = openStore(flags.store);
  const { publicClient } = makeClients({ network });
  assertLocalChain(await publicClient.getChainId());
  if (!flags["fixture-patch"])
    throw new UsageError("only the fixture solver ships in this phase: pass --fixture-patch <name> (relay-workspace is a stub)");
  const { createFixtureSolver } = await import("./solvers/fixture-solver.mjs");
  let runner = runnerLocal;
  if ((flags.runner ?? "docker") === "docker") runner = (await import("./runner-docker.mjs")).default;
  else if (flags.runner !== "local") throw new UsageError("--runner must be docker or local");
  console.log("PassPay provider. UNAUDITED / TESTNET ONLY. Local anvil only.");
  const p = await startProvider({
    network,
    account,
    publicClient,
    store,
    solver: createFixtureSolver({ patch: flags["fixture-patch"] }),
    runner,
    journalDir: flags.journal ?? path.resolve(".passpay/provider-journal"),
    keeper: !flags["no-keeper"],
    intervalMs: Number(flags["interval-ms"] ?? 2000),
    policy: {
      prerun: !flags["no-prerun"],
      unsafeLocalPrerun: !!flags["unsafe-local-prerun"],
      withdrawToRelay: !!flags["withdraw-to-relay"],
      ...(flags["max-reward"] ? { maxReward: BigInt(flags["max-reward"]) } : {}),
      ...(flags["max-fees"] ? { maxFees: BigInt(flags["max-fees"]) } : {}),
    },
    ...(flags["register-stake"] ? { register: { stake: BigInt(flags["register-stake"]) } } : {}),
  });
  console.log(`provider ${p.address} running`);
  const stop = async () => {
    await p.stop();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli(main);
