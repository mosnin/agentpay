// Optional browser smoke run of the built dApp against a throwaway local anvil.
// LOCAL ANVIL ONLY. UNAUDITED / TESTNET ONLY. Not part of test:protocol,
// because it needs a Chrome binary.
//
//   npm run dapp:build && node protocol/dapp/scripts/smoke.mjs [--chrome /usr/bin/google-chrome] [--shots <dir>]
//
// It deploys the core contracts, runs one job to completion and posts a second
// job left in its baseline, serves dist on 127.0.0.1, injects the deployment
// through the Settings storage key and an EIP-1193 shim that forwards to the
// anvil node (whose dev accounts are unlocked), then drives the pages: the
// feed lists both jobs, the job page draws the baseline committee through the
// wallet path, the decrypt action runs on the completed job, and the other
// pages render without errors.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, toHex, zeroAddress } from "viem";
import { startAnvil } from "../../test/lib/anvil.mjs";
import { ensureBuilt, loadAbis } from "../../test/lib/build.mjs";
import { runScenario, REWARD, FEE, CLAIM_BOND, APPEAL_BOND, WINDOWS } from "../test/lib/scenario.mjs";
import { SETTINGS_KEY } from "../src/lib/settings.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "../dist");
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const chrome = opt("--chrome", "/usr/bin/google-chrome");
const shots = opt("--shots", "");

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
function serve(dir) {
  const srv = http.createServer((req, res) => {
    const p = path.join(dir, decodeURIComponent(new URL(req.url, "http://x").pathname));
    const f = p.endsWith("/") ? path.join(p, "index.html") : p;
    if (!f.startsWith(dir) || !fs.existsSync(f)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(f)] ?? "application/octet-stream" }).end(fs.readFileSync(f));
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv)));
}

ensureBuilt();
if (!fs.existsSync(path.join(dist, "index.html"))) throw new Error("run npm run dapp:build first");
const { chromium } = await import("playwright");
const abis = loadAbis();
const node = await startAnvil({});
const srv = await serve(dist);
const browser = await chromium.launch({ executablePath: chrome, headless: true });
const failures = [];
try {
  const ctx = await runScenario(node, abis);
  // A second job, left in its baseline round.
  const now = await node.now();
  await node.write(ctx.people.buyer, {
    ...ctx.escrow,
    functionName: "postJob",
    args: [{
      termsHash: keccak256(toHex("terms-2")), termsCID: "bafkreiterms", reward: REWARD * 2n, verifierFee: FEE, claimBond: CLAIM_BOND,
      appealBond: APPEAL_BOND, testsBond: 0n, hiddenTestsHash: `0x${"00".repeat(32)}`, deadline: now + 86400n, windows: WINDOWS,
      controller: zeroAddress, refundTo: zeroAddress,
    }],
    value: REWARD * 2n + 3n * FEE,
  });
  await node.mine(3);
  const network = { ...ctx.network, rpc: node.url };
  const settings = { profile: "anvil", overrides: {}, deployment: network };
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (e) => failures.push(`pageerror: ${e.message}`));
  // Gateway fetches fail on purpose here (no local IPFS node); everything else counts.
  page.on("console", (m) => m.type() === "error" && !/Failed to load resource|ERR_CONNECTION_REFUSED/.test(m.text()) && failures.push(`console: ${m.text()}`));
  await page.addInitScript(
    ({ key, settings, rpc, account }) => {
      localStorage.setItem(key, settings);
      let id = 0;
      window.ethereum = {
        on() {},
        removeListener() {},
        async request({ method, params }) {
          if (method === "eth_requestAccounts" || method === "eth_accounts") return [account];
          const res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
          const j = await res.json();
          if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
          return j.result;
        },
      };
    },
    { key: SETTINGS_KEY, settings: JSON.stringify(settings), rpc: node.url, account: ctx.people.stranger },
  );
  const base = `http://127.0.0.1:${srv.address().port}/`;
  const shot = async (name) => shots && (fs.mkdirSync(shots, { recursive: true }), await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }));
  const expectText = async (text, what) => {
    try {
      await page.getByText(text, { exact: false }).first().waitFor({ timeout: 15000 });
    } catch {
      failures.push(`${what}: "${text}" not shown`);
    }
  };

  await page.goto(`${base}#/`);
  await expectText("UNAUDITED TESTNET", "banner");
  await expectText("Job 2", "feed");
  await expectText("Job 1", "feed");
  await shot("jobs");

  await page.getByRole("button", { name: "Connect wallet" }).click();
  await page.goto(`${base}#/job/2`);
  await expectText("Draw baseline committee", "job 2 actions");
  await shot("job2-before");
  const row = page.locator("li", { hasText: "Draw baseline committee" });
  await row.getByRole("button", { name: "Send" }).click();
  await expectText("Confirmed", "draw through the wallet path");
  const job = await node.read({ ...ctx.escrow, functionName: "job", args: [2n] });
  const info = await node.read({ ...ctx.panel, functionName: "roundInfo", args: [job.baselineRound] });
  if (Number(info[0]) !== 1) failures.push(`baseline round of job 2 is not Voting after the dApp draw (status ${info[0]})`);
  await page.waitForTimeout(7000);
  await expectText("commit ends", "job 2 timeline after the draw");
  await shot("job2-after-draw");

  await page.goto(`${base}#/job/1`);
  await expectText("Decrypt patch of submission 1", "job 1 decrypt action");
  await shot("job1");
  // Post a bounty through the terms builder (pin-it-yourself mode).
  await page.goto(`${base}#/post`);
  await page.getByLabel("Repository URL").fill("https://example.invalid/sum-repo.git");
  await page.getByLabel("Commit (40 or 64 hex)").fill("a".repeat(40));
  await page.getByLabel("Required test ids (one per line)").fill("sum adds");
  await expectText("CID of these bytes", "post: canonical terms");
  const cid = await page.locator("span", { hasText: "CID of these bytes" }).locator("code").getAttribute("title");
  await page.getByPlaceholder("CID you pinned").fill(cid);
  await page.getByRole("button", { name: "Use", exact: true }).click();
  await page.getByRole("button", { name: "Post bounty" }).click();
  await expectText("Posted.", "post: postJob through the wallet path");
  await shot("post-done");
  const count = await node.read({ ...ctx.escrow, functionName: "jobCount" });
  if (count !== 3n) failures.push(`expected 3 jobs after posting through the dApp, found ${count}`);

  for (const [route, text] of [["#/post", "Canonical terms"], ["#/verifiers", "Stake distribution"], ["#/withdraw", "Escrow (rewards"], [`#/agent/${ctx.people.provider}`, "Provider score"], ["#/settings", "Import a deployment"]]) {
    await page.goto(`${base}${route}`);
    await expectText(text, route);
    await shot(route.replace(/[#/]/g, "_").slice(0, 40) || "root");
  }
} finally {
  await browser.close();
  srv.close();
  await node.stop();
}
if (failures.length) {
  console.error(`smoke: ${failures.length} failure(s)\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log("smoke: ok (local anvil only)");
