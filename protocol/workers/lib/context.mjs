// Shared plumbing for the reference workers and the buyer CLI: network files,
// clients, keys from env vars, stores, contract handles and argv parsing.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Keys are only ever read from an environment variable named by --key-env.
// They are never accepted in argv and never printed.
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, createWalletClient, defineChain, getAddress, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DirStore, KuboStore } from "../../sdk/store.mjs";
import { CONTRACT_NAMES, loadArtifacts } from "../../sdk/contracts.mjs";

/** This phase runs on local anvil only. */
export const LOCAL_CHAIN_ID = 31337;

/** Error for user-facing CLI problems (printed without a stack). */
export class UsageError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.name = "UsageError";
    this.exitCode = code;
  }
}

/** Read a network.json / deployment file. */
export function loadNetwork(file) {
  if (!file) throw new UsageError("--network <file> is required");
  let net;
  try {
    net = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new UsageError(`cannot read network file ${file}: ${e.message}`);
  }
  if (!net.contracts?.escrow || !net.contracts?.panel || !net.contracts?.registry)
    throw new UsageError(`network file ${file} lacks contracts.escrow, panel or registry`);
  return net;
}

/**
 * Account from the env var named `name`. Throws a UsageError that never
 * contains the value.
 */
export function accountFromKeyEnv(name, env = process.env) {
  if (!name) throw new UsageError("--key-env <VAR> is required: the private key is read only from that environment variable");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new UsageError("--key-env takes an environment variable NAME, not a key");
  const raw = env[name];
  if (!raw) throw new UsageError(`environment variable ${name} is empty or unset`);
  const pk = raw.trim().startsWith("0x") ? raw.trim() : `0x${raw.trim()}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new UsageError(`environment variable ${name} does not hold a 32-byte hex private key`);
  try {
    return privateKeyToAccount(pk);
  } catch {
    throw new UsageError(`environment variable ${name} does not hold a valid private key`);
  }
}

/** Refuse anything but local anvil (this phase never broadcasts publicly). */
export function assertLocalChain(chainId) {
  if (Number(chainId) !== LOCAL_CHAIN_ID)
    throw new UsageError(
      `chainId ${chainId} refused: this phase runs on local anvil (31337) only and never broadcasts to a public network`,
      3,
    );
}

/**
 * Clients for a network. Pass an existing publicClient/walletClient (tests) or
 * an account (local signer); the RPC URL comes from network.rpc.
 * @param {{ network: any, account?: any, publicClient?: any, walletClient?: any, rpc?: string }} o
 */
export function makeClients({ network, account, publicClient, walletClient, rpc }) {
  const url = rpc ?? network.rpc;
  const chain =
    publicClient?.chain ??
    defineChain({
      id: Number(network.chainId),
      name: network.name ?? "anvil",
      nativeCurrency: { name: "Ether", symbol: network.asset?.symbol ?? "ETH", decimals: 18 },
      rpcUrls: { default: { http: [url] } },
    });
  const pc = publicClient ?? createPublicClient({ chain, transport: http(url), pollingInterval: 100, cacheTime: 0 });
  let wc = walletClient;
  if (!wc && account) wc = createWalletClient({ account, chain, transport: http(url ?? pc.transport?.url) });
  return { publicClient: pc, walletClient: wc, chain, account: wc?.account ?? account };
}

/** A content store from a spec: a directory path, or an http(s) Kubo API URL. */
export function openStore(spec) {
  if (!spec) throw new UsageError("--store <dir|kubo-url> is required");
  if (typeof spec !== "string") return spec;
  if (/^https?:\/\//.test(spec)) return new KuboStore(spec);
  return new DirStore(path.resolve(spec));
}

/** {address, abi} per role for the deployment. */
export function contractHandles(network, abis) {
  const out = {};
  for (const [role, name] of Object.entries(CONTRACT_NAMES)) {
    const a = network.contracts?.[role];
    if (!a || /^0x0{40}$/i.test(a) || !abis[name]) continue;
    out[role] = { address: getAddress(a), abi: abis[name] };
  }
  return out;
}

export async function loadAbis(abis) {
  return abis ?? (await loadArtifacts());
}

/**
 * Minimal argv parser: --flag value, --flag=value, boolean flags, positionals.
 * Refuses anything that looks like a private key.
 * @param {string[]} argv
 * @param {{ booleans?: string[], multi?: string[] }} [spec]
 */
export function parseArgs(argv, { booleans = [], multi = [], hexOk = ["commit"] } = {}) {
  const flags = {};
  const positionals = [];
  const looksLikeKey = (v) => /^(0x)?[0-9a-fA-F]{64}$/.test(String(v).trim());
  const refuse = () => {
    throw new UsageError("refusing what looks like a private key in argv; put it in an env var and pass --key-env <VAR>");
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      let [k, v] = a.slice(2).split(/=(.*)/s, 2);
      if (booleans.includes(k)) {
        flags[k] = v === undefined ? true : v !== "false";
        continue;
      }
      if (v === undefined) {
        v = argv[++i];
        if (v === undefined) throw new UsageError(`--${k} needs a value`);
      }
      if (looksLikeKey(v) && !hexOk.includes(k)) refuse();
      if (multi.includes(k)) (flags[k] ??= []).push(v);
      else flags[k] = v;
    } else {
      if (looksLikeKey(a)) refuse();
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

/** Split a command string into argv (whitespace, with '...' and "..." quoting). No shell is involved. */
export function splitArgv(s) {
  const out = [];
  let cur = "";
  let q = null;
  let has = false;
  for (const c of String(s)) {
    if (q) {
      if (c === q) q = null;
      else cur += c;
    } else if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (q) throw new UsageError(`unbalanced quote in ${s}`);
  if (has || cur) out.push(cur);
  return out;
}

/** Simple timestamped logger with a worker tag. */
export function makeLogger(tag, sink = console.log) {
  return (msg) => sink(`[${tag}] ${msg}`);
}

/** Latest block number and timestamp. */
export async function chainNow(publicClient) {
  const b = await publicClient.getBlock({ blockTag: "latest" });
  return { block: b.number, now: b.timestamp };
}

/** Run a worker entry point as a CLI with consistent error handling. */
export function runCli(main) {
  main(process.argv.slice(2)).catch((e) => {
    if (e instanceof UsageError) {
      console.error(`error: ${e.message}`);
      process.exit(e.exitCode);
    }
    console.error(e?.shortMessage ?? e?.message ?? String(e));
    process.exit(1);
  });
}
