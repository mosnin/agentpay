// Decode raw protocol logs into the event shape chain.mjs folds. Pure: the
// ABIs and addresses are passed in, so node tests and the browser share it.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { decodeEventLog } from "viem";

export const ROLE_CONTRACT = Object.freeze({
  escrow: "PassEscrow",
  registry: "BondRegistry",
  panel: "VerifierPanel",
  ledger: "ReputationLedger",
});

/**
 * @param {any[]} logs raw logs (address, topics, data, blockNumber, logIndex, transactionHash)
 * @param {Record<string, any[]>} abis {PassEscrow: abi, ...} (abi.json shape)
 * @param {Record<string, string>} contracts {escrow: 0x.., registry: 0x.., ...}
 * @param {Map<bigint, number>|Record<string, number>} [timestamps] block number -> unix seconds
 */
export function decodeProtocolLogs(logs, abis, contracts, timestamps) {
  const byAddr = new Map();
  for (const [role, name] of Object.entries(ROLE_CONTRACT)) {
    const addr = contracts?.[role];
    if (addr && abis?.[name]) byAddr.set(String(addr).toLowerCase(), { role, abi: abis[name] });
  }
  const tsOf = (n) => {
    if (!timestamps) return undefined;
    if (timestamps instanceof Map) return timestamps.get(BigInt(n));
    return timestamps[String(n)];
  };
  const out = [];
  for (const l of logs) {
    const c = byAddr.get(String(l.address).toLowerCase());
    if (!c) continue;
    let d;
    try {
      d = decodeEventLog({ abi: c.abi, data: l.data, topics: l.topics, strict: true });
    } catch {
      continue; // unknown or malformed log: skipped, never guessed
    }
    out.push({
      eventName: d.eventName,
      args: d.args,
      contract: c.role,
      address: l.address,
      blockNumber: BigInt(l.blockNumber),
      logIndex: Number(l.logIndex),
      transactionHash: l.transactionHash,
      timestamp: tsOf(l.blockNumber),
    });
  }
  out.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
  return out;
}
