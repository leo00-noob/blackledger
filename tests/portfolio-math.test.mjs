import assert from "node:assert/strict";
import test from "node:test";
import { periodReturnPct } from "../lib/server/portfolio-math.ts";

test("period return compounds rather than subtracting cumulative percentages", () => {
  assert.ok(Math.abs(periodReturnPct(50, 80) - 20) < 1e-10);
  assert.ok(Math.abs(periodReturnPct(-20, 0) - 25) < 1e-10);
  assert.equal(periodReturnPct(20, 20), 0);
});

test("undefined return base is not fabricated", () => {
  assert.equal(periodReturnPct(-100, -100), null);
  assert.equal(periodReturnPct(NaN, 0), null);
  assert.equal(periodReturnPct(0, -100), -100);
});
