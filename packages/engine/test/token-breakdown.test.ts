import assert from "node:assert/strict";
import { test } from "node:test";
import { addTokenBreakdowns, emptyTokenBreakdown, validTokenBreakdown } from "../src/turn-budget.js";

const parts = { input: 10, cacheRead: 80, cacheWrite: 5, output: 5 };
const measured = { tokens: 100, tokenBreakdown: parts };

test("token partitions aggregate only when the entire reported total is attributable", () => {
  assert.deepEqual(addTokenBreakdowns(measured, measured), { input: 20, cacheRead: 160, cacheWrite: 10, output: 10 });
  assert.deepEqual(addTokenBreakdowns({ tokens: 0 }, measured), parts);
  assert.deepEqual(addTokenBreakdowns(measured, { tokens: 0 }), parts);
  assert.deepEqual(addTokenBreakdowns({ tokens: 0 }, { tokens: 0 }), emptyTokenBreakdown);
  assert.equal(addTokenBreakdowns({ tokens: 50 }, measured), undefined);
  assert.equal(addTokenBreakdowns(measured, { tokens: 50 }), undefined);
  assert.equal(validTokenBreakdown(101, parts), undefined);
  assert.equal(validTokenBreakdown(100, { ...parts, cacheRead: -80, input: 170 }), undefined);
  assert.equal(validTokenBreakdown(100, { ...parts, input: NaN }), undefined);
});
