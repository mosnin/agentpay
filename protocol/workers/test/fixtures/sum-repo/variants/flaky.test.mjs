// Flaky variant: fails on about half of the runs. The runner exports the run
// index as PASSPAY_RUN_INDEX (0, 1, 2); the coin is a hash of a seed and that
// index, so it differs between runs but is reproducible.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

test("flaky coin", () => {
  const index = process.env.PASSPAY_RUN_INDEX ?? "0";
  const byte = createHash("sha256").update(`passpay-flaky:${index}`).digest()[0];
  assert.ok(byte % 2 === 0, `coin came up odd on run ${index}`);
});
