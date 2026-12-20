// Collects the protocol test files that exist and runs them with node --test,
// one file at a time. Directories that have no tests yet are skipped, so
// `npm run test:protocol` works while build units land in any order.
// Usage: node protocol/scripts/run-tests.mjs [extra node --test flags]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const TEST_DIRS = [
  "protocol/test",
  "protocol/sdk/test",
  "protocol/workers/test",
  "protocol/cli/test",
  "protocol/dapp/test",
];

export function collectTests() {
  const files = [];
  for (const dir of TEST_DIRS) {
    const abs = path.join(repoRoot, dir);
    if (!fs.existsSync(abs)) continue;
    for (const n of fs.readdirSync(abs).sort())
      if (n.endsWith(".test.mjs") && fs.statSync(path.join(abs, n)).isFile()) files.push(`${dir}/${n}`);
  }
  return files;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = collectTests();
  if (files.length === 0) {
    console.error("run-tests: no protocol test files found");
    process.exit(1);
  }
  console.log(`run-tests: ${files.length} file(s)\n  ${files.join("\n  ")}`);
  const r = spawnSync(
    process.execPath,
    ["--test", "--test-concurrency=1", ...process.argv.slice(2), ...files],
    { cwd: repoRoot, stdio: "inherit" },
  );
  process.exit(r.status ?? 1);
}
