// Bounded log scanning and a pinned multi-RPC failover transport.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Provenance: makeFailoverTransport is adapted from agenteconomy
// src/chain-transport.js (commit 301038f), class ReleaseProvider: the stateless
// method allowlist, loopback-or-HTTPS endpoint rule, the admission check that
// pins chainId plus the deployment anchor block hash (plus optional runtime code
// hashes) before a peer is used, a 30 s admission cache and a cool-down for
// failed peers. Rewritten from an ethers JsonRpcProvider into a viem transport.
// See protocol/vendor/agenteconomy.json.
import { createTransport, keccak256, numberToHex, parseTransaction } from "viem";

/** Max blocks per eth_getLogs request (Hosting design, INDEXING). */
export const DEFAULT_STEP = 2000n;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Scan logs in bounded block ranges with retries, returning them in chain order.
 * @param {{ client: any, address?: string|string[], events?: any[], event?: any, args?: any,
 *   fromBlock: bigint|number, toBlock?: bigint|number|"latest", step?: bigint|number,
 *   retries?: number, retryDelayMs?: number, onRange?: (from: bigint, to: bigint) => void }} o
 * @returns {Promise<any[]>}
 */
export async function scanLogs({
  client,
  address,
  events,
  event,
  args,
  fromBlock,
  toBlock,
  step = DEFAULT_STEP,
  retries = 3,
  retryDelayMs = 200,
  onRange,
}) {
  let from = BigInt(fromBlock);
  const to = toBlock === undefined || toBlock === "latest" ? await client.getBlockNumber() : BigInt(toBlock);
  let size = BigInt(step);
  if (size < 1n) throw new Error("step must be >= 1");
  const out = [];
  while (from <= to) {
    const end = from + size - 1n < to ? from + size - 1n : to;
    let logs;
    for (let attempt = 0; ; attempt++) {
      try {
        logs = await client.getLogs({
          ...(address ? { address } : {}),
          ...(events ? { events } : {}),
          ...(event ? { event } : {}),
          ...(args ? { args } : {}),
          fromBlock: from,
          toBlock: end,
          strict: false,
        });
        break;
      } catch (e) {
        const msg = String(e?.details ?? e?.shortMessage ?? e?.message ?? "");
        // Providers that cap ranges below `step`: halve and retry this range.
        if (/range|too many (results|logs)|response size|413/i.test(msg) && size > 1n && attempt < retries + 8) {
          size = size / 2n || 1n;
          logs = null;
          break;
        }
        if (attempt >= retries) throw e;
        await sleep(retryDelayMs * 2 ** attempt);
      }
    }
    if (logs === null) continue;
    onRange?.(from, end);
    out.push(...logs);
    from = end + 1n;
  }
  out.sort((a, b) =>
    a.blockNumber === b.blockNumber ? Number(a.logIndex) - Number(b.logIndex) : a.blockNumber < b.blockNumber ? -1 : 1,
  );
  return out;
}

const STATELESS = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getBalance",
  "eth_getCode",
  "eth_getStorageAt",
  "eth_getProof",
  "eth_call",
  "eth_estimateGas",
  "eth_feeHistory",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_getTransactionCount",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
  "eth_getLogs",
  "eth_getBlockReceipts",
  "eth_getBlockTransactionCountByHash",
  "eth_getBlockTransactionCountByNumber",
  "eth_getTransactionByBlockNumberAndIndex",
  "eth_getTransactionByBlockHashAndIndex",
  "eth_createAccessList",
  "eth_blobBaseFee",
  "net_version",
  "web3_clientVersion",
]);

const UNAVAILABLE = /too many requests|rate.?limit|temporar(il)?y unavailable|missing trie node|historical state (is )?unavailable/i;

/** Error raised when an endpoint fails the anchor check. */
export class AnchorMismatchError extends Error {
  constructor(url, why) {
    super(`RPC ${url} rejected: ${why}`);
    this.name = "AnchorMismatchError";
    this.url = url;
  }
}

/** Only HTTPS, or plain HTTP on loopback, and never credentials in the URL. */
export function checkRpcUrl(url) {
  const u = new URL(url);
  const loop = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.username || u.password || (u.protocol !== "https:" && !(u.protocol === "http:" && loop)))
    throw new Error(`RPC ${url}: chain connections require HTTPS or loopback HTTP without credentials`);
  return u.href;
}

let rpcId = 0;
async function post(fetchFn, url, method, params, timeoutMs) {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  if (!res.ok) {
    const e = new Error(`HTTP ${res.status} from ${url}`);
    e.transient = true;
    throw e;
  }
  const row = await res.json();
  if (row?.jsonrpc !== "2.0" || Object.hasOwn(row, "result") === Object.hasOwn(row, "error")) {
    const e = new Error(`malformed JSON-RPC response from ${url}`);
    e.transient = true;
    throw e;
  }
  return row;
}

/**
 * A viem transport over several RPC URLs that only uses an endpoint after it
 * proves it serves the pinned deployment: same chainId, same block hash at the
 * deployment block, and (when given) the same runtime code hash for each
 * pinned contract. Failed or mismatched endpoints cool down and the next one
 * is tried.
 *
 * @param {string[]} urls
 * @param {{ chainId: number, deploymentBlock: number|bigint, deploymentBlockHash: string,
 *   contracts?: Record<string,string>, codeHashes?: Record<string,string> }} anchor
 * @param {{ fetch?: typeof fetch, timeoutMs?: number, admitTtlMs?: number, cooldownMs?: number,
 *   allowSend?: boolean }} [opts]
 */
export function makeFailoverTransport(urls, anchor, opts = {}) {
  if (!Array.isArray(urls) || urls.length === 0) throw new Error("makeFailoverTransport needs at least one URL");
  if (!anchor || anchor.chainId === undefined || anchor.deploymentBlock === undefined || !anchor.deploymentBlockHash)
    throw new Error("makeFailoverTransport needs an anchor {chainId, deploymentBlock, deploymentBlockHash}");
  const fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = opts.timeoutMs ?? 8000;
  const admitTtl = opts.admitTtlMs ?? 30_000;
  const cooldown = opts.cooldownMs ?? 5000;
  const allowSend = opts.allowSend ?? true;
  const peers = [...new Set(urls.map(checkRpcUrl))].map((url) => ({ url, until: 0, retryAt: 0, lastError: null }));
  let selected = peers[0];
  const expectedHash = String(anchor.deploymentBlockHash).toLowerCase();

  async function admit(peer) {
    if (peer.until > Date.now()) return;
    const call = async (m, p) => {
      const row = await post(fetchFn, peer.url, m, p, timeoutMs);
      if (row.error) throw new AnchorMismatchError(peer.url, `${m} failed: ${row.error.message}`);
      return row.result;
    };
    const chain = await call("eth_chainId", []);
    if (BigInt(chain) !== BigInt(anchor.chainId))
      throw new AnchorMismatchError(peer.url, `chainId ${BigInt(chain)} != pinned ${anchor.chainId}`);
    const block = await call("eth_getBlockByNumber", [numberToHex(BigInt(anchor.deploymentBlock)), false]);
    if (!block || String(block.hash).toLowerCase() !== expectedHash)
      throw new AnchorMismatchError(peer.url, `block ${anchor.deploymentBlock} hash ${block?.hash} != pinned deploymentBlockHash`);
    for (const [key, want] of Object.entries(anchor.codeHashes ?? {})) {
      const addr = anchor.contracts?.[key];
      if (!addr) continue;
      const code = await call("eth_getCode", [addr, "latest"]);
      if (!code || code === "0x" || keccak256(code).toLowerCase() !== String(want).toLowerCase())
        throw new AnchorMismatchError(peer.url, `runtime code of ${key} does not match the pinned code hash`);
    }
    peer.until = Date.now() + admitTtl;
    peer.lastError = null;
  }

  async function request({ method, params = [] }) {
    if (method === "eth_sendRawTransaction") {
      if (!allowSend) throw Object.assign(new Error("sending is disabled on this transport"), { code: 4200 });
      const tx = parseTransaction(params[0]);
      if (tx.chainId !== undefined && BigInt(tx.chainId) !== BigInt(anchor.chainId))
        throw Object.assign(new Error("a signed transaction for the pinned chain is required"), { code: -32602 });
    } else if (!STATELESS.has(method)) {
      throw Object.assign(
        new Error(`${method} is not available on the pinned failover transport (use a wallet for signing)`),
        { code: 4200 },
      );
    }
    const order = [selected, ...peers.filter((p) => p !== selected)];
    let cause;
    for (const peer of order) {
      if (peer.retryAt > Date.now()) continue;
      try {
        await admit(peer);
        const row = await post(fetchFn, peer.url, method, params, timeoutMs);
        if (row.error && (row.error.code === 429 || row.error.code === -32002 || UNAVAILABLE.test(row.error.message ?? ""))) {
          const e = new Error(row.error.message);
          e.transient = true;
          throw e;
        }
        selected = peer;
        if (row.error) throw Object.assign(new Error(row.error.message), { code: row.error.code, data: row.error.data, rpc: true });
        return row.result;
      } catch (e) {
        if (e.rpc) throw e; // a definite answer from an admitted endpoint (e.g. a revert)
        cause = e;
        peer.lastError = e;
        peer.until = 0;
        peer.retryAt = Date.now() + cooldown;
      }
    }
    throw Object.assign(new Error(`no RPC endpoint matching the pinned deployment could serve ${method}`, { cause }), {
      code: -32603,
    });
  }

  return ({ chain } = {}) =>
    createTransport(
      { key: "passpay-failover", name: "PassPay pinned failover", request, retryCount: 0, type: "passpay-failover" },
      {
        peers,
        /** URL of the endpoint that served the last request. */
        activeUrl: () => selected.url,
        chain,
      },
    );
}
