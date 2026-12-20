// Preloaded into every test command the runners start (NODE_OPTIONS
// --import), before any repository or patched code loads.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// It freezes the exports of node:assert, node:assert/strict and node:test, so
// patched code that the tests import cannot replace assertion functions or
// the test API with no-ops (offchain-r2-01). The freeze is shallow on purpose:
// freezing prototypes would break node's own error classes.
//
// This raises the bar; it is not a sandbox. Patched code still runs in the
// same process as the tests and can, for example, write forged reporter
// output and exit. See protocol/README.md, Known issues.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
for (const id of ["node:assert", "node:assert/strict", "node:test"]) {
  const m = require(id);
  Object.freeze(m);
  for (const k of Reflect.ownKeys(m)) {
    const d = Object.getOwnPropertyDescriptor(m, k);
    if (d && "value" in d && typeof d.value === "function") Object.freeze(d.value);
  }
}
Object.freeze(require("node:assert").strict);
