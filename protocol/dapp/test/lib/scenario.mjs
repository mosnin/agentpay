// A recorded happy-path job on the real contracts, for the dApp state tests.
// LOCAL ANVIL ONLY. UNAUDITED / TESTNET ONLY.
//
// Deploys the four core contracts through deploy.mjs, registers 6 verifiers
// and 1 provider, posts a job, runs the baseline (FAIL), a submission (PASS),
// lets the challenge window elapse and claims. At each named checkpoint it
// calls `onCheckpoint(name, ctx)` with the chain time and block, so a caller
// can fold the logs seen so far and compare with the contracts.
import { getAddress, keccak256, toHex, zeroAddress } from "viem";
import { DEFAULT_PARAMS, deployProtocol } from "../../../scripts/deploy.mjs";
import { scanLogs } from "../../../sdk/events.mjs";
import { drawArgs } from "../../../sdk/contracts.mjs";
import { commitHash, newSalt, VERDICT } from "../../../sdk/verdict.mjs";
import { keyCommit, newKey } from "../../../sdk/seal.mjs";
import { decodeProtocolLogs } from "../../src/lib/decode.mjs";

export const WINDOWS = { commit: 600, reveal: 600, challenge: 3600, claim: 3600 };
export const PARAMS = { ...DEFAULT_PARAMS, minPool: 3n };
export const REWARD = 10n ** 17n;
export const FEE = 10n ** 15n;
export const CLAIM_BOND = 10n ** 15n;
export const APPEAL_BOND = 10n ** 15n;

/** Scan and decode every protocol log of a deployment, with block timestamps. */
export async function loadEvents(client, network, abis) {
  const addresses = Object.values(network.contracts).filter(Boolean);
  const logs = await scanLogs({ client, address: addresses, fromBlock: BigInt(network.deploymentBlock) });
  const ts = new Map();
  for (const n of new Set(logs.map((l) => l.blockNumber))) ts.set(n, Number((await client.getBlock({ blockNumber: n })).timestamp));
  return decodeProtocolLogs(logs, abis, network.contracts, ts);
}

/**
 * @param {any} node anvil harness (protocol/test/lib/anvil.mjs)
 * @param {Record<string, any[]>} abis
 * @param {(name: string, ctx: any) => Promise<void>} onCheckpoint
 */
export async function runScenario(node, abis, onCheckpoint = async () => {}) {
  const { addresses, network } = await deployProtocol({ publicClient: node.publicClient, walletClient: node.wallet(0), params: PARAMS });
  const c = (role, name) => ({ address: addresses[role], abi: abis[name] });
  const registry = c("registry", "BondRegistry");
  const panel = c("panel", "VerifierPanel");
  const escrow = c("escrow", "PassEscrow");
  const read = (x, functionName, args = []) => node.publicClient.readContract({ ...x, functionName, args });
  const acct = node.accounts;
  const people = { buyer: acct[1], provider: acct[2], stranger: acct[10], verifiers: [...acct.slice(3, 10), acct[11]] };

  const stake = 10n ** 18n;
  await node.write(people.provider, { ...registry, functionName: "register", args: [1, toHex(1n, { size: 32 }), "", 0n], value: stake });
  for (const v of people.verifiers)
    await node.write(v, { ...registry, functionName: "register", args: [2, toHex(2n, { size: 32 }), "", 0n], value: stake });

  const K = newKey();
  const ctx = { node, network, addresses, abis, people, K: toHex(K), escrow, panel, registry, read };
  const checkpoint = async (name) => {
    const block = await node.publicClient.getBlock();
    await onCheckpoint(name, { ...ctx, now: Number(block.timestamp), blockNumber: Number(block.number) });
  };

  const now = await node.now();
  const jobParams = {
    termsHash: keccak256(toHex("terms")),
    termsCID: "bafkreiterms",
    reward: REWARD,
    verifierFee: FEE,
    claimBond: CLAIM_BOND,
    appealBond: APPEAL_BOND,
    testsBond: 0n,
    hiddenTestsHash: `0x${"00".repeat(32)}`,
    deadline: BigInt(now) + 7n * 86400n,
    windows: WINDOWS,
    controller: zeroAddress,
    refundTo: zeroAddress,
  };
  await node.write(people.buyer, { ...escrow, functionName: "postJob", args: [jobParams], value: REWARD + 3n * FEE });
  const jobId = 1n;
  await checkpoint("posted");

  async function vote(roundId, verdict, name) {
    await node.mine(3);
    await checkpoint(`${name}:drawable`);
    await node.write(people.stranger, { ...panel, functionName: "draw", args: await drawArgs(node.publicClient, panel, roundId) });
    const members = (await read(panel, "roundInfo", [roundId]))[5];
    const rh = keccak256(toHex(`result-${roundId}`));
    const salts = {};
    for (const m of members) {
      salts[m] = newSalt();
      await node.write(m, { ...panel, functionName: "commitVote", args: [roundId, commitHash(roundId, m, verdict, rh, salts[m])] });
    }
    await checkpoint(`${name}:committed`);
    await node.increaseTime(WINDOWS.commit + 1);
    for (const m of members) await node.write(m, { ...panel, functionName: "revealVote", args: [roundId, verdict, rh, salts[m]] });
    await node.increaseTime(WINDOWS.reveal + 1);
    await node.mine(1);
    await checkpoint(`${name}:revealed`);
    return members.map((m) => getAddress(m));
  }

  const job0 = await read(escrow, "job", [jobId]);
  await vote(job0.baselineRound, VERDICT.FAIL, "baseline");
  await node.write(people.stranger, { ...escrow, functionName: "tallyBaseline", args: [jobId] });
  await checkpoint("open");

  await node.write(people.provider, {
    ...escrow,
    functionName: "submit",
    args: [jobId, keccak256(toHex("ciphertext")), keyCommit(K), "bafkreipatch"],
    value: 3n * FEE + CLAIM_BOND,
  });
  await checkpoint("submitted");
  const sub0 = await read(escrow, "sub", [1n]);
  await vote(sub0.round1, VERDICT.PASS, "round1");
  await node.write(people.stranger, { ...escrow, functionName: "tally", args: [1n] });
  await checkpoint("passed");
  await node.increaseTime(WINDOWS.challenge + 1);
  await node.mine(1);
  await checkpoint("final");
  await node.write(people.provider, { ...escrow, functionName: "claim", args: [1n, toHex(K)] });
  await checkpoint("completed");
  return ctx;
}
