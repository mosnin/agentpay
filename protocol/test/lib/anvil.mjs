// Local anvil harness for PassPay tests. LOCAL ANVIL ONLY: this helper never
// talks to a public network.
//
// const node = await startAnvil({ name: "escrow" });   // port 18548 unless PASSPAY_TEST_PORT_ESCROW is set
// node.publicClient, node.accounts, node.wallets[i] or node.wallets[address]
// await node.increaseTime(3600); await node.mine(2);
// const id = await node.snapshot(); await node.revert(id);
// await node.stop();
//
// Robustness: each suite has a reserved port; if it is busy (for example two
// copies of a suite running in parallel) the helper falls back to a free port
// chosen by the OS. It waits for eth_accounts, detects an early anvil exit,
// spawns anvil in its own process group and kills that group on stop(), on
// process exit and on SIGINT/SIGTERM, so no anvil is ever left behind.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  encodeFunctionData,
  getAddress,
  http,
  numberToHex,
} from "viem";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ANVIL_BIN = path.join(repoRoot, "node_modules/@foundry-rs/anvil/bin.mjs");

/** Reserved ports per suite (spec, build plan U1). */
export const PORTS = Object.freeze({
  legacy: 18546,
  toolchain: 18547,
  escrow: 18548,
  verification: 18549,
  relay: 18550,
  integration: 18551,
  e2e: 18552,
  cli: 18553,
});

/** Port for a named suite, honoring PASSPAY_TEST_PORT_<NAME>. */
export function portFor(name) {
  const env = process.env[`PASSPAY_TEST_PORT_${String(name).toUpperCase()}`];
  if (env) {
    const p = Number(env);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) throw new Error(`bad PASSPAY_TEST_PORT_${name.toUpperCase()}=${env}`);
    return p;
  }
  const p = PORTS[name];
  if (!p) throw new Error(`unknown suite name ${name}; pass { port } explicitly`);
  return p;
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host: "127.0.0.1", exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

function osPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen({ port: 0, host: "127.0.0.1", exclusive: true }, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const live = new Set();
let hooksInstalled = false;

function killGroup(child, signal = "SIGKILL") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

// Anvil spills historical state to $HOME/.foundry/anvil/tmp and does not
// remove it when killed, so long suites filled the disk (about 1.7 GB per
// instance). Each instance gets its own throwaway HOME, removed on exit.
const homes = new Map();

function removeHome(child) {
  const dir = homes.get(child);
  if (!dir) return;
  homes.delete(child);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on("exit", () => {
    for (const c of live) killGroup(c);
    for (const c of live) removeHome(c);
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(sig, () => {
      for (const c of live) killGroup(c);
      process.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGTERM" ? 15 : 1));
    });
  }
}

/**
 * Start a local anvil node.
 * @param {{ name?: string, port?: number, accounts?: number, balance?: number,
 *   chainId?: number, args?: string[], timeoutMs?: number }} [opts]
 */
export async function startAnvil(opts = {}) {
  installHooks();
  const chainId = opts.chainId ?? 31337;
  const accountsN = opts.accounts ?? 20;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let preferred = opts.port ?? (opts.name ? portFor(opts.name) : await osPort());

  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = attempt === 0 && (await portFree(preferred)) ? preferred : await osPort();
    if (port !== preferred && attempt === 0)
      console.log(`# anvil: port ${preferred} busy, using ${port} (local anvil only)`);
    try {
      return await boot({ port, chainId, accountsN, timeoutMs, opts });
    } catch (e) {
      lastErr = e;
      preferred = await osPort();
    }
  }
  throw lastErr;
}

async function boot({ port, chainId, accountsN, timeoutMs, opts }) {
  const argv = [
    ANVIL_BIN,
    "--port", String(port),
    "--host", "127.0.0.1",
    "--chain-id", String(chainId),
    "--accounts", String(accountsN),
    "--silent",
  ];
  if (opts.balance) argv.push("--balance", String(opts.balance));
  if (opts.args) argv.push(...opts.args);
  let stderr = "";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-anvil-home-"));
  const child = spawn(process.execPath, argv, {
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
    env: { ...process.env, TARGET_TOOL: "anvil", HOME: home },
  });
  homes.set(child, home);
  child.stderr.on("data", (d) => {
    stderr = (stderr + d).slice(-4000);
  });
  child.unref();
  child.stderr.unref?.();
  live.add(child);
  let exited = false;
  child.once("exit", () => {
    exited = true;
    live.delete(child);
    removeHome(child);
  });

  const url = `http://127.0.0.1:${port}`;
  const chain = defineChain({
    id: chainId,
    name: "Anvil (local)",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const transport = http(url, { retryCount: 0 });
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 50, cacheTime: 0 });

  const started = Date.now();
  let accounts;
  while (!accounts) {
    if (exited) throw new Error(`anvil exited during startup on port ${port}: ${stderr.trim()}`);
    if (Date.now() - started > timeoutMs) {
      killGroup(child);
      throw new Error(`anvil did not answer eth_accounts on port ${port} within ${timeoutMs}ms`);
    }
    try {
      accounts = await publicClient.request({ method: "eth_accounts" });
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  // Guard against answering from another process's anvil that won a port race:
  // if our own child exited (bind failure), retry on another port.
  await new Promise((r) => setTimeout(r, 150));
  if (exited) throw new Error(`anvil exited during startup on port ${port}: ${stderr.trim()}`);
  const actualChainId = await publicClient.getChainId();
  if (actualChainId !== chainId) {
    killGroup(child);
    throw new Error(`port ${port} answered with chainId ${actualChainId}, expected ${chainId}`);
  }
  accounts = accounts.map((a) => getAddress(a));

  const wallets = accounts.map((a) => createWalletClient({ account: a, chain, transport }));
  accounts.forEach((a, i) => {
    wallets[a] = wallets[i];
    wallets[a.toLowerCase()] = wallets[i];
  });

  const rpc = (method, params = []) => publicClient.request({ method, params });

  // Why a tx that simulated fine reverted onchain: the traced revert data,
  // decoded against the call's ABI when possible, plus gas used and limit.
  async function revertDetail(hash, abi, gasLimit) {
    try {
      const tr = await rpc("debug_traceTransaction", [hash, { tracer: "callTracer" }]);
      if (process.env.PASSPAY_TRACE_DIR) {
        const tx = await publicClient.getTransaction({ hash });
        fs.mkdirSync(process.env.PASSPAY_TRACE_DIR, { recursive: true });
        fs.writeFileSync(
          path.join(process.env.PASSPAY_TRACE_DIR, `${hash}.json`),
          JSON.stringify({ tx, trace: tr }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2),
        );
      }
      let reason = tr.error ?? "unknown";
      if (tr.output && tr.output !== "0x") {
        try {
          const d = decodeErrorResult({ abi, data: tr.output });
          reason = `${d.errorName}(${(d.args ?? []).join(", ")})`;
        } catch {
          reason += ` data ${tr.output.slice(0, 74)}`;
        }
      }
      const inner = (tr.calls ?? []).filter((c) => c.error).map((c) => `${c.to}: ${c.error}`);
      const block = await publicClient.getBlock({ blockTag: "latest" });
      return `: ${reason}; gasUsed ${BigInt(tr.gasUsed)} of ${gasLimit ?? BigInt(tr.gas)}; block ${block.number} ts ${block.timestamp}${inner.length ? `; inner ${inner.join("; ")}` : ""}`;
    } catch (e) {
      return ` (no trace: ${e.shortMessage ?? e.message})`;
    }
  }

  const node = {
    url,
    port,
    chain,
    chainId,
    publicClient,
    accounts,
    wallets,
    /** @param {string|number} who address or account index */
    wallet(who) {
      const w = typeof who === "number" ? wallets[who] : wallets[getAddress(who)];
      if (!w) throw new Error(`no unlocked anvil wallet for ${who}`);
      return w;
    },
    rpc,
    /** Advance time by `seconds` and mine one block so block.timestamp moves. */
    async increaseTime(seconds) {
      await rpc("evm_increaseTime", [numberToHex(BigInt(seconds))]);
      await rpc("evm_mine");
    },
    /** Set the next block timestamp and mine it. */
    async setTime(timestamp) {
      await rpc("evm_setNextBlockTimestamp", [numberToHex(BigInt(timestamp))]);
      await rpc("evm_mine");
    },
    async mine(n = 1) {
      await rpc("anvil_mine", [numberToHex(BigInt(n))]);
    },
    async now() {
      return (await publicClient.getBlock()).timestamp;
    },
    async snapshot() {
      return rpc("evm_snapshot");
    },
    async revert(id) {
      const ok = await rpc("evm_revert", [id]);
      if (!ok) throw new Error(`evm_revert(${id}) failed`);
      return ok;
    },
    async setBalance(address, wei) {
      await rpc("anvil_setBalance", [address, numberToHex(BigInt(wei))]);
    },
    /** Deploy an artifact ({abi, bytecode}) from an account; returns the address. */
    async deploy(artifact, args = [], from = accounts[0], value) {
      const hash = await node.wallet(from).deployContract({
        abi: artifact.abi,
        bytecode: artifact.bytecode,
        args,
        ...(value !== undefined ? { value } : {}),
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`deploy reverted (${hash})`);
      return receipt.contractAddress;
    },
    /** Simulate then send a write; returns the receipt. Reverts throw with the decoded error. */
    async write(from, { address, abi, functionName, args = [], value }) {
      const account = getAddress(typeof from === "number" ? accounts[from] : from);
      const { request } = await publicClient.simulateContract({
        address,
        abi,
        functionName,
        args,
        account,
        ...(value !== undefined ? { value } : {}),
      });
      // Estimate here and send with a margin, as workers/lib/tx.mjs does.
      // Leaving the estimate to anvil's eth_sendTransaction occasionally gave
      // a limit a few thousand gas short under CPU load (traced as out of
      // gas inside PassEscrow.claim and tally, the E7 and E8 flake).
      const est = await publicClient.estimateGas({
        account,
        to: address,
        data: encodeFunctionData({ abi, functionName, args }),
        ...(value !== undefined ? { value } : {}),
      });
      const gas = (est * 12n) / 10n + 20_000n;
      const hash = await node.wallet(account).writeContract({ ...request, gas });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`${functionName} reverted (${hash})${await revertDetail(hash, abi, gas)}`);
      return receipt;
    },
    async read({ address, abi, functionName, args = [] }) {
      return publicClient.readContract({ address, abi, functionName, args });
    },
    async stop() {
      if (exited) return;
      const done = new Promise((r) => child.once("exit", r));
      killGroup(child, "SIGTERM");
      const t = setTimeout(() => killGroup(child, "SIGKILL"), 2000);
      await done;
      clearTimeout(t);
    },
  };
  return node;
}

/** Run fn(node) with a fresh anvil and always stop it afterwards. */
export async function withAnvil(opts, fn) {
  const node = await startAnvil(opts);
  try {
    return await fn(node);
  } finally {
    await node.stop();
  }
}
