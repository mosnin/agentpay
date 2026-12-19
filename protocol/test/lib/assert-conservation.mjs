// Payment safety invariant helper (spec, security design):
//   assetBalance(holder) == sum of every liability the contract tracks.
// The caller supplies the liability parts it reads from the contract under
// test; this helper reads the actual balance and fails with a labeled
// breakdown when they differ.
import assert from "node:assert/strict";
import { erc20Abi, getAddress } from "viem";

const ZERO = "0x0000000000000000000000000000000000000000";

/** Native ETH balance when asset is address(0), else the ERC-20 balance. */
export async function assetBalance(publicClient, asset, holder) {
  if (!asset || BigInt(asset) === 0n) return publicClient.getBalance({ address: getAddress(holder) });
  return publicClient.readContract({
    address: getAddress(asset),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [getAddress(holder)],
  });
}

function toBig(v) {
  if (Array.isArray(v)) return v.reduce((a, x) => a + toBig(x), 0n);
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  throw new TypeError(`conservation part must be bigint, safe integer, decimal string or array, got ${typeof v}`);
}

/**
 * Sum a per-account public mapping (for example `owed`) over the given accounts.
 * @param {*} publicClient
 * @param {{ address: string, abi: any[], accounts: string[], functionName?: string }} q
 */
export async function sumMapping(publicClient, { address, abi, accounts, functionName = "owed" }) {
  let total = 0n;
  const seen = new Set();
  for (const a of accounts) {
    const key = getAddress(a);
    if (seen.has(key)) continue;
    seen.add(key);
    total += await publicClient.readContract({ address, abi, functionName, args: [key] });
  }
  return total;
}

/**
 * Assert balance == sum(parts).
 * @param {*} publicClient
 * @param {{ holder: string, asset?: string, parts: Record<string, bigint | number | string | Array<bigint>>, label?: string }} q
 * @returns {Promise<bigint>} the balance
 */
export async function assertConservation(publicClient, { holder, asset = ZERO, parts, label = "conservation" }) {
  const balance = await assetBalance(publicClient, asset, holder);
  const entries = Object.entries(parts).map(([k, v]) => [k, toBig(v)]);
  const sum = entries.reduce((a, [, v]) => a + v, 0n);
  if (balance !== sum) {
    const lines = entries.map(([k, v]) => `  ${k}: ${v}`).join("\n");
    assert.fail(
      `${label}: balance of ${holder} is ${balance} but liabilities sum to ${sum} (diff ${balance - sum})\n${lines}`,
    );
  }
  return balance;
}

/** Assert the holder's asset balance is exactly zero (after everyone withdrew). */
export async function assertDrained(publicClient, { holder, asset = ZERO, label = "drained" }) {
  const balance = await assetBalance(publicClient, asset, holder);
  assert.equal(balance, 0n, `${label}: ${holder} still holds ${balance}`);
}
