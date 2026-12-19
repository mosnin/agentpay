// Injected EIP-1193 wallet only. Every write is simulated against the pinned
// read client first (so a revert shows its decoded error and nothing is
// signed), then sent through the wallet, then awaited.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { createWalletClient, custom, defineChain, erc20Abi, getAddress, numberToHex } from "viem";
import { releaseOrigin } from "./origin.mjs";
import { ZERO_ADDRESS } from "./network.mjs";

/** A viem chain object for a profile (no viem/chains import, so no extra URLs). */
export function chainFor(profile) {
  return defineChain({
    id: Number(profile.chainId),
    name: profile.label ?? profile.name ?? `chain ${profile.chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [profile.rpc] } },
    testnet: true,
  });
}

/**
 * Wallet use is refused on shared gateway path origins (another site could
 * share the origin and its storage). Returns {ok} or {ok:false, reason,
 * switchTo?} where switchTo is the isolated CID subdomain to move to.
 */
export function walletOriginCheck(location = globalThis.location) {
  if (!location) return { ok: true };
  let o;
  try {
    o = releaseOrigin(location);
  } catch {
    return { ok: false, reason: "this page address could not be checked" };
  }
  if (!o.shared) return { ok: true };
  if (o.switchTo) return { ok: false, reason: "This gateway path shares its origin with other sites. Open the CID subdomain to use a wallet.", switchTo: o.switchTo };
  return { ok: false, reason: "This address is a shared gateway origin. Open the dApp on its own origin (a CID subdomain or a local build) to use a wallet." };
}

export function injected() {
  return typeof window !== "undefined" ? window.ethereum ?? null : null;
}

/** Ask the injected wallet for accounts. */
export async function connect() {
  const eth = injected();
  if (!eth) throw new Error("No injected wallet (EIP-1193) found. Install a browser wallet or open this page in one.");
  const accounts = await eth.request({ method: "eth_requestAccounts" });
  if (!accounts?.length) throw new Error("The wallet returned no account");
  return getAddress(accounts[0]);
}

/** Make sure the wallet is on the profile's chain, offering to add it if missing. */
export async function ensureChain(profile) {
  const eth = injected();
  const want = numberToHex(Number(profile.chainId));
  const have = await eth.request({ method: "eth_chainId" });
  if (String(have).toLowerCase() === want.toLowerCase()) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] });
  } catch (e) {
    if (e?.code !== 4902) throw new Error(`Switch the wallet to chain ${profile.chainId} (${profile.label ?? profile.name}) first`);
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: want, chainName: profile.label ?? profile.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [profile.rpc] }],
    });
  }
  const now = await eth.request({ method: "eth_chainId" });
  if (String(now).toLowerCase() !== want.toLowerCase()) throw new Error(`Wallet is not on chain ${profile.chainId}`);
}

export function walletClient(profile, account) {
  return createWalletClient({ account, chain: chainFor(profile), transport: custom(injected()) });
}

/** Short readable message from a viem error (decoded custom error names included). */
export function errorText(e) {
  const cause = e?.walk?.((x) => x?.data?.errorName) ?? null;
  if (cause?.data?.errorName) return `Reverted: ${cause.data.errorName}${cause.data.args?.length ? `(${cause.data.args.join(", ")})` : ""}`;
  return String(e?.shortMessage ?? e?.details ?? e?.message ?? e).split("\n")[0];
}

/**
 * Simulate, send and confirm one contract write.
 * @param {{ profile: any, publicClient: any, account: string, address: string, abi: any[],
 *   functionName: string, args?: any[], value?: bigint, onStatus?: (s: string) => void }} o
 */
export async function sendWrite({ profile, publicClient, account, address, abi, functionName, args = [], value, onStatus = () => {} }) {
  const origin = walletOriginCheck();
  if (!origin.ok) throw new Error(origin.reason);
  await ensureChain(profile);
  onStatus("Simulating");
  const { request } = await publicClient.simulateContract({ address, abi, functionName, args, account, ...(value ? { value } : {}) });
  onStatus("Confirm in your wallet");
  const hash = await walletClient(profile, account).writeContract(request);
  onStatus(`Sent ${hash.slice(0, 10)}, waiting for the receipt`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted in block ${receipt.blockNumber}`);
  onStatus("Confirmed");
  return receipt;
}

/**
 * ERC-20 deployments only: approve `spender` for exactly `amount` when the
 * allowance is short. ETH deployments (asset 0x0) do nothing.
 */
export async function ensureAllowance({ profile, publicClient, account, spender, amount, onStatus }) {
  const asset = profile.asset?.address ?? ZERO_ADDRESS;
  if (!amount || getAddress(asset) === ZERO_ADDRESS) return null;
  const have = await publicClient.readContract({ address: asset, abi: erc20Abi, functionName: "allowance", args: [account, spender] });
  if (have >= amount) return null;
  return sendWrite({ profile, publicClient, account, address: asset, abi: erc20Abi, functionName: "approve", args: [spender, amount], onStatus });
}

/** Value to attach: native ETH carries msg.value, ERC-20 deployments carry 0 (approve instead). */
export function valueFor(profile, amount) {
  const asset = profile.asset?.address ?? ZERO_ADDRESS;
  return getAddress(asset) === ZERO_ADDRESS ? amount : 0n;
}

/** Sign the fixed PassPay message with the wallet (used by deriveEncKey). */
export function signMessageFn(profile, account) {
  return (message) => walletClient(profile, account).signMessage({ account, message });
}
