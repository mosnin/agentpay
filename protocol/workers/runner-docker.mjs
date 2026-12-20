// runner-docker: the production reference runner. Same contract as
// runner-local, but every setup, test and hidden-test command runs in
//   docker run --rm --network none --read-only --cap-drop ALL
//     --security-opt no-new-privileges --pids-limit 256 --memory 2g --cpus 2
//     --tmpfs /tmp -v <checkout>:/work -w /work image@digest argv...
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// The checkout, the patch checks (size, protectedGlobs, git apply --check) and
// the hidden bundle handling are the shared code in runner-local.mjs; only the
// command execution differs. terms.image.digest is required and must be
// pinned by digest (name@sha256:<hex> or sha256:<hex>).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { execArgv, runWith } from "./runner-local.mjs";
import { VERDICT } from "../sdk/verdict.mjs";

export const DOCKER_LABEL = "runner-docker (network none, read-only, cap-drop ALL)";

/**
 * Image references runner-docker accepts: an anchored OCI reference pinned by
 * digest (lowercase repository path, optional registry host and tag) or a
 * bare sha256 digest. It can never start with "-", so it can never be read
 * as a docker option (offchain-r1-01).
 */
export const IMAGE_REF_RE =
  /^(?:(?:[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}|sha256:[0-9a-f]{64})$/;

/** True when `image` is a digest-pinned reference safe to put in docker argv. */
export function validImageRef(image) {
  return typeof image === "string" && IMAGE_REF_RE.test(image);
}

/** True when `docker info` succeeds; otherwise {ok:false, reason}. */
export function dockerAvailable() {
  const r = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 15_000 });
  if (r.error) return { ok: false, reason: `docker not runnable: ${r.error.code ?? r.error.message}` };
  if (r.status !== 0) return { ok: false, reason: `docker info failed: ${(r.stderr || r.stdout).trim().split("\n")[0]}` };
  return { ok: true, version: r.stdout.trim() };
}

/** The docker argv for one command (exported for tests and audits). */
/** Where runner-docker mounts the assert/test freeze preload. */
export const GUARD_IN_CONTAINER = "/opt/passpay/test-guard.mjs";

export function dockerArgv({ image, workDir, argv, runIndex, limits = {}, name, roFiles = [], guardFile }) {
  if (!validImageRef(image)) throw new Error(`refusing image reference ${JSON.stringify(image)}`);
  const out = [
    "run", "--rm",
    ...(name ? ["--name", name] : []),
    "--network", "none",
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", String(limits.pids ?? 256),
    "--memory", String(limits.memory ?? "2g"),
    "--cpus", String(limits.cpus ?? 2),
    "--tmpfs", "/tmp:rw,size=256m",
    "--user", String(limits.user ?? "1000:1000"),
    "-e", "HOME=/tmp",
    ...(runIndex !== undefined ? ["-e", `PASSPAY_RUN_INDEX=${runIndex}`] : []),
    "-v", `${workDir}:/work`,
    // Hidden test files are bind-mounted read-only over the checkout.
    ...roFiles.flatMap((f) => ["-v", `${f.host}:/work/${f.rel}:ro`]),
    // Test commands preload the assert/test freeze (offchain-r2-01).
    ...(guardFile ? ["-v", `${guardFile}:${GUARD_IN_CONTAINER}:ro`, "-e", `NODE_OPTIONS=--import=${GUARD_IN_CONTAINER}`] : []),
    "-w", "/work",
    image,
    ...argv,
  ];
  return out;
}

/**
 * Same contract as runner-local run().
 * @param {Parameters<typeof import("./runner-local.mjs").run>[0] & { limits?: object }} opts
 */
export async function run(opts) {
  const image = opts.terms?.image?.digest;
  if (!validImageRef(image)) {
    return {
      verdict: VERDICT.FAIL,
      verdictName: "FAIL",
      reason: "no_image",
      detail: "runner-docker needs terms.image.digest pinned by sha256",
      runs: [],
      logs: "",
    };
  }
  const exec = async (argv, o) => {
    const name = `passpay-run-${randomUUID()}`;
    const args = dockerArgv({
      image, workDir: o.cwd, argv, runIndex: o.env.PASSPAY_RUN_INDEX, limits: opts.limits, name, roFiles: o.roFiles ?? [],
      guardFile: o.guardFile,
    });
    const r = await execArgv(["docker", ...args], { ...o, env: { PATH: process.env.PATH, HOME: o.env.HOME } });
    // Killing the docker CLI does not stop the container: kill it by name.
    if (r.timedOut) spawnSync("docker", ["kill", name], { timeout: 30_000 });
    return r;
  };
  return runWith(exec, { ...opts, label: DOCKER_LABEL });
}

export const runnerDocker = { name: "runner-docker", label: DOCKER_LABEL, run };
export default runnerDocker;
