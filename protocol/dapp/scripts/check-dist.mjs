// Static constraints for the built PassPay dApp (protocol/dapp/dist).
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
//   1. dist/index.html references assets only through relative "./" paths.
//   2. No "/api/" string appears anywhere in dist.
//   3. No http(s) origin appears except the ones network.json declares (rpc,
//      rpcBackups, ipfsGateways of every profile) and the namespace identifier
//      allowlist below (URIs used as names inside bundled libraries, never
//      fetched).
//   4. Exactly one .js and one .css file in dist/assets.
// Exit code 0 when every check passes, 1 otherwise.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { declaredOrigins } from "../src/lib/network.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.argv[2] ?? path.join(here, "../dist"));

/** URI prefixes that are identifiers, not endpoints. */
export const NAMESPACE_ALLOWLIST = [
  ["http://www.w3.org/", "XML, SVG, XLink and MathML namespaces in react-dom"],
  ["https://www.w3.org/", "XML namespaces"],
  ["https://json-schema.org/", "JSON Schema meta-schema identifiers in ajv"],
  ["http://json-schema.org/", "JSON Schema draft-07 meta-schema identifiers in ajv"],
  ["https://raw.githubusercontent.com/ajv-validator/ajv/master/lib/refs/data.json", "ajv $data meta-schema identifier"],
  ["https://passpay.invalid/", "PassPay terms schema $id (the .invalid TLD never resolves)"],
];

const URL_RE = /https?:\/\/[A-Za-z0-9.-]+(?::\d+)?[^\s"'`<>)\\]*/g;

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

export function checkDist(distDir) {
  const errors = [];
  if (!fs.existsSync(path.join(distDir, "index.html"))) return [`${distDir}/index.html not found; run the vite build first`];
  const html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");

  // 1. relative asset references only
  const refs = [...html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
  if (!refs.length) errors.push("index.html references no assets");
  for (const r of refs) if (!r.startsWith("./")) errors.push(`index.html references "${r}"; only relative ./ paths are allowed`);

  // 4. one js, one css
  const assets = fs.existsSync(path.join(distDir, "assets")) ? fs.readdirSync(path.join(distDir, "assets")) : [];
  const js = assets.filter((f) => f.endsWith(".js"));
  const css = assets.filter((f) => f.endsWith(".css"));
  if (js.length !== 1) errors.push(`expected exactly one .js in dist/assets, found ${js.length}: ${js.join(", ")}`);
  if (css.length !== 1) errors.push(`expected exactly one .css in dist/assets, found ${css.length}: ${css.join(", ")}`);
  for (const r of refs) if (r.startsWith("./") && !fs.existsSync(path.join(distDir, r))) errors.push(`index.html references missing file ${r}`);

  // network.json declares the allowed origins
  const netFile = path.join(distDir, "network.json");
  if (!fs.existsSync(netFile)) errors.push("dist/network.json is missing");
  const allowed = new Set(fs.existsSync(netFile) ? declaredOrigins(JSON.parse(fs.readFileSync(netFile, "utf8"))) : []);

  // 2 and 3 over every text file in dist
  const found = new Map();
  for (const file of walk(distDir)) {
    if (!/\.(js|css|html|json|txt|svg|map)$/i.test(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const rel = path.relative(distDir, file);
    if (text.includes("/api/")) errors.push(`${rel} contains the string "/api/"`);
    if (rel === "network.json") continue; // its own origins are the declaration
    for (const m of text.matchAll(URL_RE)) {
      const url = m[0];
      if (NAMESPACE_ALLOWLIST.some(([p]) => url.startsWith(p))) continue;
      let origin;
      try {
        origin = new URL(url).origin;
      } catch {
        origin = url;
      }
      if (allowed.has(origin)) continue;
      found.set(origin, `${rel}: ${url.slice(0, 80)}`);
    }
  }
  for (const [origin, where] of found) errors.push(`undeclared origin ${origin} (${where})`);
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkDist(dist);
  if (errors.length) {
    console.error(`check-dist: ${errors.length} problem(s) in ${dist}`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`check-dist: ok (${dist}): relative ./ assets, no "/api/", only declared origins, one .js and one .css`);
}
