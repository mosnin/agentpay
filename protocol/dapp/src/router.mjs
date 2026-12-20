// Minimal hash router for the PassPay dApp. No dependency; pure parse and
// format functions so node tests can import it.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Routes:
//   #/                 jobs        (query: status, min, max, deadline)
//   #/post             post
//   #/job/:id          job         (decimal id)
//   #/agent/:address   agent       (0x hex; the page checks the full address)
//   #/verifiers        verifiers
//   #/withdraw         withdraw
//   #/settings         settings

const ROUTES = [
  { name: "jobs", pattern: /^\/?$/ },
  { name: "post", pattern: /^\/post\/?$/ },
  { name: "job", pattern: /^\/job\/([0-9]{1,78})\/?$/, keys: ["id"] },
  { name: "agent", pattern: /^\/agent\/(0x[0-9a-fA-F]{1,40})\/?$/, keys: ["address"] },
  { name: "verifiers", pattern: /^\/verifiers\/?$/ },
  { name: "withdraw", pattern: /^\/withdraw\/?$/ },
  { name: "settings", pattern: /^\/settings\/?$/ },
];

export const ROUTE_NAMES = ROUTES.map((r) => r.name);

/**
 * Parse a location hash ("#/job/12?x=1") into {name, params, query, path}.
 * Unknown paths give {name: "notfound"}.
 * @param {string} hash
 */
export function parseHash(hash) {
  let h = String(hash ?? "");
  if (h.startsWith("#")) h = h.slice(1);
  if (!h.startsWith("/")) h = `/${h}`;
  const qi = h.indexOf("?");
  const path = qi >= 0 ? h.slice(0, qi) : h;
  const query = {};
  if (qi >= 0) {
    for (const [k, v] of new URLSearchParams(h.slice(qi + 1))) query[k] = v;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return { name: "notfound", params: {}, query, path };
  }
  for (const r of ROUTES) {
    const m = r.pattern.exec(decoded);
    if (!m) continue;
    const params = {};
    (r.keys ?? []).forEach((k, i) => {
      params[k] = m[i + 1];
    });
    if (r.name === "job") params.id = BigInt(params.id).toString();
    return { name: r.name, params, query, path: decoded };
  }
  return { name: "notfound", params: {}, query, path: decoded };
}

/**
 * Build a hash for a route.
 * @param {string} name
 * @param {Record<string,string|number|bigint>} [params]
 * @param {Record<string,string|number|undefined|null>} [query]
 */
export function href(name, params = {}, query) {
  let p;
  switch (name) {
    case "jobs":
      p = "/";
      break;
    case "job":
      p = `/job/${BigInt(params.id).toString()}`;
      break;
    case "agent":
      p = `/agent/${String(params.address)}`;
      break;
    case "post":
    case "verifiers":
    case "withdraw":
    case "settings":
      p = `/${name}`;
      break;
    default:
      throw new Error(`unknown route ${name}`);
  }
  const q = Object.entries(query ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (q.length) p += `?${new URLSearchParams(q.map(([k, v]) => [k, String(v)])).toString()}`;
  return `#${p}`;
}
