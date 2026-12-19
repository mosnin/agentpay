// Decode-and-verify before signing. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Pattern from examples/reference-agent/wallet-signer.mjs: the worker builds
// the calldata, decodes it again with the contract ABI and refuses to sign
// unless the function name, the arguments, the target address, the value and
// the chain match the intended call and the worker's fixed policy, and the gas
// estimate is under the gas cap. Every send is simulated first so a revert is
// reported with its decoded error and never broadcast. Sends from one sender
// are serialized so nonces never collide.
import { decodeFunctionData, encodeFunctionData, getAddress } from "viem";

/** Thrown when a transaction does not match the intent or the policy. */
export class TxPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = "TxPolicyError";
  }
}

const norm = (v) => {
  if (typeof v === "bigint") return `n${v}`;
  if (typeof v === "number") return `n${BigInt(v)}`;
  if (typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v)) return v.toLowerCase();
  if (Array.isArray(v)) return v.map(norm);
  if (v instanceof Uint8Array) return `0x${Buffer.from(v).toString("hex")}`;
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]));
  return v;
};
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

/**
 * Verify a fully built transaction against the intended call and the policy.
 * Pure: no I/O. Throws TxPolicyError on any mismatch.
 * @param {{ to: string, data: `0x${string}`, value?: bigint, gas?: bigint, chainId: number }} tx
 * @param {{ address: string, abi: any[], functionName: string, args?: any[], value?: bigint }} intent
 * @param {{ chainId: number, allow: Record<string, string[]>, maxValue?: bigint, maxGas?: bigint }} policy
 *   `allow` maps a lowercase contract address to the function names this worker may call on it.
 */
export function verifyTx(tx, intent, policy) {
  if (Number(tx.chainId) !== Number(policy.chainId))
    throw new TxPolicyError(`chainId ${tx.chainId} is not the policy chain ${policy.chainId}`);
  const to = getAddress(tx.to);
  if (to !== getAddress(intent.address)) throw new TxPolicyError(`target ${to} is not the intended ${intent.address}`);
  const allowed = policy.allow?.[to.toLowerCase()];
  if (!allowed) throw new TxPolicyError(`target ${to} is not in the worker policy`);
  let decoded;
  try {
    decoded = decodeFunctionData({ abi: intent.abi, data: tx.data });
  } catch (e) {
    throw new TxPolicyError(`calldata does not decode: ${e.shortMessage || e.message}`);
  }
  if (decoded.functionName !== intent.functionName)
    throw new TxPolicyError(`calldata calls ${decoded.functionName}, intended ${intent.functionName}`);
  if (!allowed.includes(decoded.functionName))
    throw new TxPolicyError(`${decoded.functionName} on ${to} is not allowed by the worker policy`);
  if (!same(decoded.args ?? [], intent.args ?? [])) throw new TxPolicyError(`${decoded.functionName} arguments differ from the intent`);
  const value = BigInt(tx.value ?? 0n);
  if (value !== BigInt(intent.value ?? 0n)) throw new TxPolicyError(`value ${value} differs from the intended ${intent.value ?? 0n}`);
  if (policy.maxValue !== undefined && value > BigInt(policy.maxValue))
    throw new TxPolicyError(`value ${value} exceeds the policy cap ${policy.maxValue}`);
  if (policy.maxGas !== undefined && tx.gas !== undefined && BigInt(tx.gas) > BigInt(policy.maxGas))
    throw new TxPolicyError(`gas ${tx.gas} exceeds the policy cap ${policy.maxGas}`);
  return decoded;
}

/**
 * A guarded sender for one worker account.
 * @param {{ publicClient: any, walletClient: any, policy: { chainId: number, allow: Record<string,string[]>, maxValue?: bigint, maxGas?: bigint },
 *   log?: (msg: string) => void }} o
 */
export function createSender({ publicClient, walletClient, policy, log = () => {} }) {
  const account = walletClient.account;
  const allow = Object.fromEntries(Object.entries(policy.allow).map(([a, fns]) => [getAddress(a).toLowerCase(), fns]));
  const pol = { ...policy, allow, maxGas: policy.maxGas ?? 15_000_000n };
  let queue = Promise.resolve();

  async function sendNow(intent) {
    const value = BigInt(intent.value ?? 0n);
    const chainId = await publicClient.getChainId();
    if (chainId !== pol.chainId) throw new TxPolicyError(`RPC chainId ${chainId} is not the policy chain ${pol.chainId}`);
    // Simulate first: reverts are reported decoded and nothing is signed.
    await publicClient.simulateContract({
      address: getAddress(intent.address),
      abi: intent.abi,
      functionName: intent.functionName,
      args: intent.args ?? [],
      account,
      ...(value ? { value } : {}),
    });
    const data = encodeFunctionData({ abi: intent.abi, functionName: intent.functionName, args: intent.args ?? [] });
    const est = await publicClient.estimateGas({ account, to: getAddress(intent.address), data, value });
    const gas = (est * 12n) / 10n + 20_000n;
    const tx = { to: getAddress(intent.address), data, value, gas, chainId };
    verifyTx(tx, intent, pol);
    const hash = await walletClient.sendTransaction({ ...tx, account, chain: walletClient.chain });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${intent.functionName} reverted onchain (${hash})`);
    log(`sent ${intent.functionName} (${hash})`);
    return receipt;
  }

  /** Verify, sign and send; resolves to the receipt. Serialized per sender. */
  function send(intent) {
    const run = queue.then(() => sendNow(intent));
    queue = run.catch(() => {});
    return run;
  }

  /** Like send, but returns null instead of throwing when the call would revert. */
  async function trySend(intent) {
    try {
      return await send(intent);
    } catch (e) {
      if (e instanceof TxPolicyError) throw e;
      return null;
    }
  }

  return { send, trySend, address: getAddress(account.address), policy: pol };
}

/** Revert name from a viem error, when there is one. */
export function revertName(e) {
  return e?.cause?.data?.errorName ?? e?.data?.errorName ?? (String(e?.shortMessage ?? e?.message ?? "").match(/reverted with the following reason:\s*(\w+)|error:\s*(\w+)\(/)?.slice(1).find(Boolean) ?? null);
}
