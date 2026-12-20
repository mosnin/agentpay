// Package the built PassPay dApp for IPFS. Simplified from agenteconomy
// scripts/package-site.mjs (commit 301038f). UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
//   node protocol/scripts/package-dapp.mjs [--dist protocol/dapp/dist] [--out protocol/release]
//
// 1. Re-runs check-dist on the build (relative assets, no "/api/", declared
//    origins only, one .js and one .css).
// 2. Writes <out>/ipfs.json with the sha256 of every file in dist.
// 3. If ipfs-car can be imported, packs dist into <out>/dapp.car, records the
//    root CID, unpacks the CAR again and byte-compares every file with dist,
//    and only then writes the cid field. Otherwise it prints exactly
//    "CAR step skipped: ipfs-car not installed" and writes no cid field. It
//    never computes or guesses a CID any other way.
// Nothing is uploaded or pinned; serving routes are documented in
// docs/architecture/pay-on-pass.md.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { checkDist } from "../dapp/scripts/check-dist.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SKIP_MESSAGE = "CAR step skipped: ipfs-car not installed";

function args(argv) {
  const o = { dist: path.join(repoRoot, "protocol/dapp/dist"), out: path.join(repoRoot, "protocol/release") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dist") o.dist = path.resolve(argv[++i]);
    else if (argv[i] === "--out") o.out = path.resolve(argv[++i]);
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return o;
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function sameTree(a, b) {
  const fa = listFiles(a);
  const fb = listFiles(b);
  if (fa.join("\n") !== fb.join("\n")) throw new Error("CAR directory contents mismatch");
  for (const f of fa) if (!fs.readFileSync(path.join(a, f)).equals(fs.readFileSync(path.join(b, f)))) throw new Error(`CAR reconstruction mismatch: ${f}`);
}

async function ipfsCarBin() {
  try {
    await import("ipfs-car");
  } catch {
    return null;
  }
  const require = createRequire(path.join(repoRoot, "package.json"));
  const pkgDir = path.dirname(require.resolve("ipfs-car/package.json"));
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin?.["ipfs-car"] ?? "bin.js");
  return path.join(pkgDir, bin);
}

export async function packageDapp({ dist, out }) {
  if (!fs.existsSync(path.join(dist, "index.html"))) throw new Error(`no build at ${dist}; run npm run dapp:build first`);
  const problems = checkDist(dist);
  if (problems.length) throw new Error(`check-dist failed:\n  - ${problems.join("\n  - ")}`);
  const files = {};
  let totalBytes = 0;
  for (const f of listFiles(dist)) {
    const bytes = fs.readFileSync(path.join(dist, f));
    files[f] = sha256(bytes);
    totalBytes += bytes.length;
  }
  const manifest = {
    version: "passpay-dapp-release/v1",
    unaudited: true,
    note: "UNAUDITED. TESTNET / LOCAL ANVIL ONLY. sha256 of every file in protocol/dapp/dist. A cid field appears only when ipfs-car packed the build and the unpacked CAR byte-matched it.",
    files,
    fileCount: Object.keys(files).length,
    totalBytes,
  };
  fs.mkdirSync(out, { recursive: true });
  const bin = await ipfsCarBin();
  if (!bin) {
    console.log(SKIP_MESSAGE);
  } else {
    const car = path.join(out, "dapp.car");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-car-"));
    try {
      const run = (...a) => execFileSync(process.execPath, [bin, ...a], { encoding: "utf8" });
      run("pack", dist, "--output", car);
      const cid = run("roots", car).trim();
      const restored = path.join(tmp, "restored");
      fs.mkdirSync(restored);
      run("unpack", car, "-o", restored);
      // ipfs-car may unpack into a directory named after the input or the root.
      const inner = fs.existsSync(path.join(restored, "index.html")) ? restored : path.join(restored, fs.readdirSync(restored)[0]);
      sameTree(dist, inner);
      manifest.cid = cid;
      manifest.archiveSha256 = sha256(fs.readFileSync(car));
      console.log(`Verified dApp archive ${cid}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  const file = path.join(out, "ipfs.json");
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), file) || file} (${manifest.fileCount} files, ${totalBytes} bytes)`);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  packageDapp(args(process.argv.slice(2))).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
