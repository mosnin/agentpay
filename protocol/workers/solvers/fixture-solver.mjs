// Fixture solver: returns a canned unified diff. FOR TESTS ONLY.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// A solver is { name, solve(terms, repoDir) => Promise<string | null> }; null
// means "do not attempt this job". This one picks a patch file from
// protocol/workers/test/fixtures/sum-repo/patches (or `dir`) by, in order:
//   byRepo[terms.repo.url], byTest[first required test id], or `patch`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PATCH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../test/fixtures/sum-repo/patches");

/**
 * @param {{ dir?: string, byRepo?: Record<string,string|null>, byTest?: Record<string,string|null>, patch?: string|null }} [o]
 */
export function createFixtureSolver({ dir = DEFAULT_PATCH_DIR, byRepo = {}, byTest = {}, patch = null } = {}) {
  const pick = (terms) => {
    if (Object.hasOwn(byRepo, terms.repo.url)) return byRepo[terms.repo.url];
    const id = terms.test?.requiredTests?.[0];
    if (id !== undefined && Object.hasOwn(byTest, id)) return byTest[id];
    return patch;
  };
  return {
    name: "fixture-solver",
    async solve(terms, _repoDir) {
      const name = pick(terms);
      if (!name) return null;
      if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`bad fixture patch name ${name}`);
      return fs.readFileSync(path.join(dir, `${name}.diff`), "utf8");
    },
  };
}

export default createFixtureSolver;
