// Hidden test bundle for the sum fixture. It is NOT part of the materialized
// repo: the buyer encrypts it, commits to it onchain and shares its key only
// with drawn committee members.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sum } from "../src/sum.js";

test("sum handles negatives", () => {
  assert.equal(sum(-4, 1), -3);
  assert.equal(sum(10, -10), 0);
});
