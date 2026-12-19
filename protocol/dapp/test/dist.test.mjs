// check-dist and package-dapp on synthetic builds (no vite run here; the real
// build is checked by `npm run dapp:build`). UNAUDITED / TESTNET ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkDist } from "../scripts/check-dist.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const shippedNetwork = fs.readFileSync(path.join(here, "../public/network.json"), "utf8");

function fakeDist({ html, js = "console.log(1)", css = "body{}", extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-dist-"));
  fs.mkdirSync(path.join(dir, "assets"));
  fs.writeFileSync(
    path.join(dir, "index.html"),
    html ?? '<!doctype html><script type="module" src="./assets/a.js"></script><link rel="stylesheet" href="./assets/a.css">',
  );
  fs.writeFileSync(path.join(dir, "assets/a.js"), js);
  fs.writeFileSync(path.join(dir, "assets/a.css"), css);
  fs.writeFileSync(path.join(dir, "network.json"), shippedNetwork);
  for (const [f, v] of Object.entries(extra)) fs.writeFileSync(path.join(dir, f), v);
  return dir;
}

test("a clean build passes, including declared and namespace URLs", () => {
  const d = fakeDist({ js: 'fetch("http://127.0.0.1:8545");x="http://www.w3.org/2000/svg";y="https://json-schema.org/draft/2020-12/schema";z="https://dweb.link/ipfs/"' });
  assert.deepEqual(checkDist(d), []);
});

test("absolute asset paths, /api/, undeclared origins and extra bundles all fail", () => {
  const abs = checkDist(fakeDist({ html: '<script src="/assets/a.js"></script><link href="./assets/a.css">' }));
  assert.ok(abs.some((e) => /only relative/.test(e)), abs.join("\n"));
  const api = checkDist(fakeDist({ js: 'fetch("/api/jobs")' }));
  assert.ok(api.some((e) => /"\/api\/"/.test(e)), api.join("\n"));
  const origin = checkDist(fakeDist({ js: 'fetch("https://tracker.example.com/x")' }));
  assert.ok(origin.some((e) => /undeclared origin https:\/\/tracker\.example\.com/.test(e)), origin.join("\n"));
  const two = fakeDist();
  fs.writeFileSync(path.join(two, "assets/b.js"), "1");
  assert.ok(checkDist(two).some((e) => /exactly one \.js/.test(e)));
});

test("package-dapp writes per-file sha256 and never fakes a CID", async () => {
  const dist = fakeDist();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-release-"));
  const script = path.join(here, "../../scripts/package-dapp.mjs");
  const r = spawnSync(process.execPath, [script, "--dist", dist, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(fs.readFileSync(path.join(out, "ipfs.json"), "utf8"));
  assert.equal(m.unaudited, true);
  for (const f of ["index.html", "assets/a.js", "assets/a.css", "network.json"])
    assert.equal(m.files[f], createHash("sha256").update(fs.readFileSync(path.join(dist, f))).digest("hex"), f);
  let carAvailable = true;
  try {
    await import("ipfs-car");
  } catch {
    carAvailable = false;
  }
  if (carAvailable) {
    assert.match(m.cid, /^baf/);
  } else {
    assert.ok(r.stdout.split("\n").includes("CAR step skipped: ipfs-car not installed"), r.stdout);
    assert.equal("cid" in m, false, "no cid without ipfs-car");
    assert.equal(fs.existsSync(path.join(out, "dapp.car")), false);
  }
});

test("package-dapp refuses a build that fails check-dist", () => {
  const dist = fakeDist({ js: 'fetch("/api/x")' });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-release-"));
  const r = spawnSync(process.execPath, [path.join(here, "../../scripts/package-dapp.mjs"), "--dist", dist, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /check-dist failed/);
  assert.equal(fs.existsSync(path.join(out, "ipfs.json")), false);
});
