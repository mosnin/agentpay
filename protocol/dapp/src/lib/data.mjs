// Browser data access: a read client pinned to the deployment (failover
// transport from the SDK), and an incremental, cached event scan that feeds the
// pure fold in chain.mjs. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { createPublicClient } from "viem";
import { makeFailoverTransport, scanLogs } from "../../../sdk/events.mjs";
import { ABIS } from "./abis.mjs";
import { readCache, writeCache } from "./cache.mjs";
import { foldEvents } from "./chain.mjs";
import { decodeProtocolLogs } from "./decode.mjs";
import { CORE_ROLES, deploymentKey } from "./network.mjs";
import { chainFor } from "./wallet.mjs";

/** A public client that only talks to RPCs serving the pinned deployment. */
export function readClient(profile) {
  const urls = [profile.rpc, ...(profile.rpcBackups ?? [])].filter(Boolean);
  const transport = makeFailoverTransport(urls, {
    chainId: Number(profile.chainId),
    deploymentBlock: Number(profile.deploymentBlock),
    deploymentBlockHash: profile.deploymentBlockHash,
    contracts: profile.contracts,
    codeHashes: profile.codeHashes ?? {},
  });
  return createPublicClient({ chain: chainFor(profile), transport, cacheTime: 0 });
}

/**
 * Scan protocol logs from the last cached block (or deploymentBlock) to head,
 * attach block timestamps, fold. The cache is dropped when its last block hash
 * no longer matches the chain (reorg or a restarted anvil).
 */
export async function loadState(profile, client, { onProgress = () => {} } = {}) {
  const key = deploymentKey(profile);
  const head = await client.getBlock();
  let cached = await readCache(key);
  if (cached) {
    const blk = await client.getBlock({ blockNumber: BigInt(cached.lastBlock) }).catch(() => null);
    if (!blk || blk.hash !== cached.lastBlockHash || BigInt(cached.lastBlock) > head.number) cached = null;
  }
  const events = cached ? cached.events : [];
  const from = cached ? BigInt(cached.lastBlock) + 1n : BigInt(profile.deploymentBlock);
  if (from <= head.number) {
    const contracts = Object.fromEntries(CORE_ROLES.map((r) => [r, profile.contracts[r]]));
    const logs = await scanLogs({
      client,
      address: Object.values(contracts),
      fromBlock: from,
      toBlock: head.number,
      onRange: (a, b) => onProgress(`Scanned blocks ${a} to ${b} of ${head.number}`),
    });
    const ts = new Map();
    for (const n of new Set(logs.map((l) => BigInt(l.blockNumber)))) ts.set(n, Number((await client.getBlock({ blockNumber: n })).timestamp));
    events.push(...decodeProtocolLogs(logs, ABIS, contracts, ts));
    await writeCache(key, { lastBlock: head.number, lastBlockHash: head.hash, events });
  }
  return { state: foldEvents(events), events, head: { number: Number(head.number), timestamp: Number(head.timestamp), hash: head.hash } };
}
