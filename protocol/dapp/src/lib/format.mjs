// Display formatting. Pure. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { formatUnits, parseUnits } from "viem";

export function fmtAmount(v, asset = { symbol: "ETH", decimals: 18 }, { symbol = true, max = 6 } = {}) {
  if (v === undefined || v === null) return "";
  const s = formatUnits(BigInt(v), Number(asset?.decimals ?? 18));
  const [i, f = ""] = s.split(".");
  const frac = f.slice(0, max).replace(/0+$/, "");
  const grouped = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${grouped}${frac ? `.${frac}` : ""}${symbol ? ` ${asset?.symbol ?? ""}` : ""}`.trim();
}

/** Parse a decimal amount in asset units into base units; throws on junk. */
export function parseAmount(text, decimals = 18) {
  const t = String(text ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`not an amount: ${text}`);
  return parseUnits(t, Number(decimals));
}

export function short(a, n = 4) {
  if (!a) return "";
  const s = String(a);
  return s.length > 2 * n + 4 ? `${s.slice(0, 2 + n)}...${s.slice(-n)}` : s;
}

export function fmtTime(ts) {
  if (!ts) return "";
  return new Date(Number(ts) * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

/** "3d 4h", "12m 5s", "now". Negative durations read "ago". */
export function fmtDuration(seconds) {
  let s = Math.abs(Math.round(Number(seconds)));
  if (s === 0) return "now";
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const parts = d ? [`${d}d`, `${h}h`] : h ? [`${h}h`, `${m}m`] : m ? [`${m}m`, `${s}s`] : [`${s}s`];
  const out = parts.join(" ");
  return Number(seconds) < 0 ? `${out} ago` : out;
}
