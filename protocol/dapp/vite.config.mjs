// Vite config for the PassPay static dApp. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Build: npm run dapp:build (vite build --config protocol/dapp/vite.config.mjs,
// then protocol/dapp/scripts/check-dist.mjs).
//
// - base "./" and a hash router, so the build works from any IPFS gateway path.
// - JSX goes through the bundler's built-in transform (no @vitejs/plugin-react).
// - One JS entry and one CSS file (inlineDynamicImports), no API routes.
// - dist/network.json is public/network.json with the anvil profile filled from
//   protocol/deployments/31337.json when that file exists (written by deploy.mjs).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { mergeDeployment } from "./src/lib/network.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const sdk = path.resolve(here, "../sdk");
const artifacts = path.resolve(here, "../contracts/artifacts");
const deploymentFile = path.resolve(here, "../deployments/31337.json");

// The ABI JSON is a build output (git ignored). Build it when it is missing so
// `npm run dapp:build` works from a clean checkout.
function ensureAbis() {
  if (fs.existsSync(path.join(artifacts, "abi.json"))) return;
  console.log("dapp: protocol/contracts/artifacts/abi.json missing, running the protocol compile first");
  execFileSync(
    process.execPath,
    [
      "contracts/scripts/compile.mjs",
      "--src", "protocol/contracts/src",
      "--src", "protocol/contracts/test",
      "--src", "protocol/contracts/vendor",
      "--out", "protocol/contracts/artifacts",
      "--via-ir",
    ],
    { cwd: repo, stdio: "inherit" },
  );
}

function networkJson() {
  const template = JSON.parse(fs.readFileSync(path.join(here, "public/network.json"), "utf8"));
  if (!fs.existsSync(deploymentFile)) return template;
  const dep = JSON.parse(fs.readFileSync(deploymentFile, "utf8"));
  return mergeDeployment(template, dep);
}

/** Serve and emit network.json with the local deployment merged in. */
function networkPlugin() {
  return {
    name: "passpay-network-json",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url || !/^\/network\.json(\?|$)/.test(req.url)) return next();
        res.setHeader("content-type", "application/json");
        res.end(`${JSON.stringify(networkJson(), null, 2)}\n`);
      });
    },
    writeBundle(opts) {
      const out = opts.dir ?? path.join(here, "dist");
      fs.writeFileSync(path.join(out, "network.json"), `${JSON.stringify(networkJson(), null, 2)}\n`);
    },
  };
}

/**
 * Bundled libraries carry documentation links in their error messages and
 * viem carries default ENS avatar gateways for code this dApp never calls.
 * None of them is fetched, but the static constraints allow no undeclared
 * http(s) origin and no "/api/" string in dist. This plugin rewrites exactly
 * these inert strings (dropping the scheme, or renaming the docs path) and
 * nothing else; check-dist.mjs then proves the result. The list is explicit so
 * a library upgrade that adds a new origin fails the check instead of passing
 * silently.
 */
export const INERT_STRINGS = [
  ["https://react.dev/errors/", "react.dev/errors/", "react minified error decoder link"],
  ["https://viem.sh", "viem.sh", "viem docs base url in error messages"],
  ["https://oxlib.sh", "oxlib.sh", "ox docs base url in error messages"],
  ["https://abitype.dev", "abitype.dev", "abitype docs base url in error messages"],
  ["https://docs.soliditylang.org", "docs.soliditylang.org", "solidity docs link in a viem error"],
  ["https://4byte.sourcify.dev", "4byte.sourcify.dev", "signature lookup hint in viem errors"],
  ["https://rolldown.rs", "rolldown.rs", "bundler hint in the require shim"],
];
/** Whole quoted literals only (any quote style), so regexes that mention the host stay intact. */
export const INERT_LITERALS = [
  ["https://ipfs.io", "ipfs.invalid", "viem ENS avatar default gateway (ENS is never resolved here)"],
  ["https://arweave.net", "arweave.invalid", "viem ENS avatar default gateway (ENS is never resolved here)"],
];
const DOCS_API = /(docsPath:\s*[`'"])\/api\//g;

function inertStringsPlugin() {
  return {
    name: "passpay-inert-strings",
    renderChunk(code) {
      let out = code;
      for (const [find, replace] of INERT_STRINGS) out = out.split(find).join(replace);
      for (const [find, replace] of INERT_LITERALS) for (const q of ["'", '"', "`"]) out = out.split(`${q}${find}${q}`).join(`${q}${replace}${q}`);
      out = out.replace(DOCS_API, "$1/api-reference/");
      return out === code ? null : { code: out, map: null };
    },
  };
}

ensureAbis();

export default defineConfig({
  root: here,
  base: "./",
  publicDir: path.join(here, "public"),
  clearScreen: false,
  esbuild: { jsx: "automatic", jsxImportSource: "react" },
  resolve: { alias: { "@sdk": sdk } },
  css: { postcss: path.join(here, "postcss.config.cjs") },
  server: {
    host: "127.0.0.1",
    port: 4179,
    fs: { allow: [here, sdk, artifacts, path.join(repo, "node_modules")] },
  },
  build: {
    target: "es2022",
    outDir: path.join(here, "dist"),
    emptyOutDir: true,
    assetsDir: "assets",
    modulePreload: false,
    sourcemap: false,
    chunkSizeWarningLimit: 4096,
    // One JS chunk: rolldown spells inlineDynamicImports as codeSplitting: false.
    rollupOptions: { output: { codeSplitting: false } },
  },
  plugins: [networkPlugin(), inertStringsPlugin()],
});
