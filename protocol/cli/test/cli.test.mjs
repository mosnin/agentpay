// passpay CLI. LOCAL ANVIL ONLY (port 18553 unless PASSPAY_TEST_PORT_CLI is
// set). UNAUDITED / TESTNET ONLY.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { startAnvil } from "../../test/lib/anvil.mjs";
import { ensureBuilt, loadAbis } from "../../test/lib/build.mjs";
import { DEFAULT_PARAMS, deployProtocol } from "../../scripts/deploy.mjs";
import { parseAmount } from "../passpay.mjs";
import { materializeRepo } from "../../workers/test/lib/sum-repo.mjs";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../passpay.mjs");
const buyer = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 1 });
const KEY = bytesToHex(buyer.getHdKey().privateKey);
let node;
let tmp;
let networkFile;
let escrow;
let repo;

function run(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, HOME: tmp, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr, all: stdout + stderr }));
  });
}

const postArgs = (over = {}) => {
  const o = {
    "--network": networkFile,
    "--store": path.join(tmp, "store"),
    "--state": path.join(tmp, "buyer"),
    "--repo": repo.dir,
    "--commit": repo.commit,
    "--test": "node --test --test-reporter=tap test/**/*.test.mjs",
    "--required": "sum adds",
    "--protected": "test/**,package.json",
    "--reward": "0.1eth",
    "--fee": "1000000000000000",
    "--claim-bond": "1000000000000000",
    "--appeal-bond": "1000000000000000",
    "--deadline": "24",
    ...over,
  };
  return ["post", ...Object.entries(o).filter(([, v]) => v !== null).flatMap(([k, v]) => [k, v])];
};

const noLeak = (r) => {
  const bare = KEY.slice(2);
  assert.ok(!r.all.includes(bare), "output never contains the private key");
  assert.ok(!r.all.toLowerCase().includes(bare.toLowerCase()));
};

before(async () => {
  ensureBuilt();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "passpay-cli-"));
  node = await startAnvil({ name: "cli" });
  console.log(`# cli: local anvil only (${node.url})`);
  const res = await deployProtocol({ publicClient: node.publicClient, walletClient: node.wallet(0), params: { ...DEFAULT_PARAMS } });
  networkFile = path.join(tmp, "network.json");
  fs.writeFileSync(networkFile, JSON.stringify({ ...res.network, rpc: node.url }));
  escrow = { address: res.addresses.escrow, abi: loadAbis().PassEscrow };
  repo = materializeRepo("buggy", tmp);
});

after(async () => {
  await node?.stop();
});

test("post validates and refuses invalid terms without sending a tx", async () => {
  const nonce = await node.publicClient.getTransactionCount({ address: buyer.address });
  const bad = await run(postArgs({ "--key-env": "BUYER_KEY", "--appeal-bond": "1", "--commit-window": "60" }), { BUYER_KEY: KEY });
  assert.equal(bad.code, 1, bad.all);
  assert.match(bad.stdout, /invalid terms, nothing sent/);
  assert.match(bad.stdout, /appealBond must be >= verifierFee/);
  assert.match(bad.stdout, /windows\/commit/);
  noLeak(bad);
  const noTests = await run(postArgs({ "--key-env": "BUYER_KEY", "--required": null }), { BUYER_KEY: KEY });
  assert.equal(noTests.code, 1, noTests.all);
  assert.match(noTests.stdout, /requiredTests/);
  const hiddenNoBond = await run(postArgs({ "--key-env": "BUYER_KEY", "--hidden": path.join(repo.dir, "test") }), { BUYER_KEY: KEY });
  assert.equal(hiddenNoBond.code, 1);
  assert.match(hiddenNoBond.stdout, /testsBond must be > 0/);
  assert.equal(await node.publicClient.getTransactionCount({ address: buyer.address }), nonce, "no transaction was sent");
  assert.equal(await node.publicClient.readContract({ ...escrow, functionName: "jobCount" }), 0n);
});

test("a missing --key-env exits non-zero without echoing any key", async () => {
  const r = await run(postArgs(), { BUYER_KEY: KEY });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--key-env/);
  noLeak(r);
  const empty = await run(postArgs({ "--key-env": "NOT_SET" }), { BUYER_KEY: KEY });
  assert.notEqual(empty.code, 0);
  assert.match(empty.stderr, /NOT_SET is empty or unset/);
  noLeak(empty);
  const garbage = await run(postArgs({ "--key-env": "BUYER_KEY" }), { BUYER_KEY: `${KEY.slice(0, 40)}zz` });
  assert.notEqual(garbage.code, 0);
  assert.ok(!garbage.all.includes(KEY.slice(2, 40)), "a malformed key is not echoed either");
  // A key in argv is refused outright, and not echoed back.
  const argvKey = await run(["withdraw", "--network", networkFile, "--key-env", KEY], {});
  assert.notEqual(argvKey.code, 0);
  assert.match(argvKey.stderr, /private key in argv|--key-env takes an environment variable NAME/);
  noLeak(argvKey);
  assert.equal(await node.publicClient.readContract({ ...escrow, functionName: "jobCount" }), 0n);
});

test("post sends postJob and status prints the state", async () => {
  const r = await run(postArgs({ "--key-env": "BUYER_KEY" }), { BUYER_KEY: KEY });
  assert.equal(r.code, 0, r.all);
  noLeak(r);
  assert.match(r.stdout, /termsHash 0x[0-9a-f]{64}/);
  assert.match(r.stdout, /termsCID bafkrei[a-z2-7]+ \(local DirStore \(stands in for IPFS\)\)/);
  const jobId = /jobId (\d+)/.exec(r.stdout)[1];
  assert.equal(jobId, "1");
  const job = await node.publicClient.readContract({ ...escrow, functionName: "job", args: [1n] });
  assert.equal(job.reward, 10n ** 17n, "0.1eth parsed with 18 decimals");
  assert.equal(job.controller, buyer.address);
  const s = await run(["status", jobId, "--network", networkFile]);
  assert.equal(s.code, 0, s.all);
  assert.match(s.stdout, /job 1: Baseline/);
  assert.match(s.stdout, /baseline round 1: Pending/);
  const missing = await run(["status", "99", "--network", networkFile]);
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /not found/);
});

test("decrypt refuses a job that is not completed, and withdraw with nothing owed is a no-op", async () => {
  const d = await run(["decrypt", "1", "--out", path.join(tmp, "x.diff"), "--network", networkFile, "--store", path.join(tmp, "store")]);
  assert.notEqual(d.code, 0);
  assert.match(d.stderr, /not completed/);
  const w = await run(["withdraw", "--network", networkFile, "--key-env", "BUYER_KEY"], { BUYER_KEY: KEY });
  assert.equal(w.code, 0, w.all);
  assert.match(w.stdout, /nothing owed/);
  noLeak(w);
});

test("R-offchain-07: post persists hidden-test secrets before sending, and a lost receipt is recoverable", async () => {
  const hiddenArgs = (state, over = {}) =>
    postArgs({ "--key-env": "BUYER_KEY", "--state": state, "--hidden": path.join(repo.dir, "test"), "--tests-bond": "1000000000000000", ...over });
  const stateOf = (dir) => {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    return { file: path.join(dir, files[0]), st: JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8")) };
  };
  // The send is refused after the secrets exist: they must already be on disk.
  const crashDir = path.join(tmp, "buyer-crash");
  const refused = await run(hiddenArgs(crashDir, { "--max-value": "1" }), { BUYER_KEY: KEY });
  assert.notEqual(refused.code, 0, refused.all);
  noLeak(refused);
  const hash = /termsHash (0x[0-9a-f]{64})/.exec(refused.stdout)[1];
  const { st } = stateOf(crashDir);
  const saved = st.terms?.[hash];
  assert.ok(saved?.hidden?.key && saved.hidden.salt && saved.hidden.cid, "salt, key and cid persisted before postJob");
  // A real post, then the jobId link is lost (as if the receipt timed out).
  const lostDir = path.join(tmp, "buyer-lost");
  const ok = await run(hiddenArgs(lostDir), { BUYER_KEY: KEY });
  assert.equal(ok.code, 0, ok.all);
  const jobId = /jobId (\d+)/.exec(ok.stdout)[1];
  const round = /baselineRound (\d+)/.exec(ok.stdout)[1];
  const { file, st: st2 } = stateOf(lostDir);
  delete st2.jobs[jobId];
  fs.writeFileSync(file, JSON.stringify(st2));
  const share = await run(["share-tests", round, "--network", networkFile, "--state", lostDir, "--store", path.join(tmp, "store"), "--key-env", "BUYER_KEY"], { BUYER_KEY: KEY });
  assert.doesNotMatch(share.all, /no hidden-test secrets/, "secrets found through the onchain termsHash");
  assert.match(share.all, /not Voting/);
  assert.ok(stateOf(lostDir).st.jobs[jobId]?.hidden, "the jobId link is restored");
});

test("amount parsing", () => {
  assert.equal(parseAmount("123"), 123n);
  assert.equal(parseAmount("0.5eth"), 5n * 10n ** 17n);
  assert.equal(parseAmount("1.25", 6, "pUSD"), 1_250_000n);
  assert.throws(() => parseAmount("abc"));
  assert.throws(() => parseAmount(undefined, 18, "ETH", "reward"), /--reward is required/);
});

test("worker CLIs run against local anvil with --key-env only", async () => {
  const workers = path.resolve(path.dirname(CLI), "../workers");
  const keeperKey = bytesToHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 12 }).getHdKey().privateKey);
  const k = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(workers, "keeper.mjs"), "--network", networkFile, "--key-env", "KEEPER_KEY", "--once"], {
      env: { PATH: process.env.PATH, HOME: tmp, KEEPER_KEY: keeperKey },
    });
    let all = "";
    p.stdout.on("data", (d) => (all += d));
    p.stderr.on("data", (d) => (all += d));
    p.on("close", (code) => resolve({ code, all }));
  });
  assert.equal(k.code, 0, k.all);
  assert.match(k.all, /UNAUDITED/);
  assert.ok(!k.all.includes(keeperKey.slice(2)));

  // The verifier refuses the in-process runner unless the operator opts in, and never falls back to it.
  const refused = await new Promise((resolve) => {
    const q = spawn(process.execPath, [path.join(workers, "verifier.mjs"), "--network", networkFile, "--key-env", "VERIFIER_KEY", "--runner", "local"], {
      env: { PATH: process.env.PATH, HOME: tmp, VERIFIER_KEY: "0x" + "11".repeat(32) },
    });
    let out = "";
    q.stdout.on("data", (d) => (out += d));
    q.stderr.on("data", (d) => (out += d));
    q.on("close", (code) => resolve({ code, out }));
  });
  assert.notEqual(refused.code, 0, refused.out);
  assert.match(refused.out, /--unsafe-local-runner/);

  const vAcct = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 13 });
  const vKey = bytesToHex(vAcct.getHdKey().privateKey);
  const p = spawn(
    process.execPath,
    [path.join(workers, "verifier.mjs"), "--network", networkFile, "--key-env", "VERIFIER_KEY", "--store", path.join(tmp, "store"),
      "--journal", path.join(tmp, "vjournal"), "--register-stake", String(10n ** 18n), "--interval-ms", "200",
      "--runner", "local", "--unsafe-local-runner"],
    { env: { PATH: process.env.PATH, HOME: tmp, VERIFIER_KEY: vKey } },
  );
  let all = "";
  p.stdout.on("data", (d) => (all += d));
  p.stderr.on("data", (d) => (all += d));
  const t0 = Date.now();
  while (!/verifier 0x[0-9a-fA-F]{40} running/.test(all) && Date.now() - t0 < 30_000 && p.exitCode === null) await new Promise((r) => setTimeout(r, 100));
  assert.match(all, /running/, all);
  assert.match(all, /TEST ONLY/);
  const regd = await node.publicClient.readContract({ address: JSON.parse(fs.readFileSync(networkFile, "utf8")).contracts.registry, abi: loadAbis().BondRegistry, functionName: "isVerifier", args: [vAcct.address] });
  assert.equal(regd, true, "the verifier CLI registered itself with a derived encryption key");
  const code = await new Promise((resolve) => {
    p.on("close", resolve);
    p.kill("SIGTERM");
  });
  assert.equal(code, 0);
  assert.ok(!all.includes(vKey.slice(2)));
});
