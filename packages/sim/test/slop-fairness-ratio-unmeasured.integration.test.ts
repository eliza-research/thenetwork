import { expect, test } from "vitest";
import { slopMetrics } from "../src/apps/slop/metrics.ts";
import { runSlopWorld, type SlopMatcher } from "../src/apps/slop/world.ts";

const noopMatcher: SlopMatcher = {
  name: "noop",
  propose: () => ({ proposals: [] }),
};

test("fairness min/max date ratio is unmeasured, not perfect or worst, when no group has a date", () => {
  const m = slopMetrics(runSlopWorld({ seed: 13, perCity: 60, weeks: 1, matcher: noopMatcher }));
  expect(m.dates).toBe(0);
  // With fewer than two measured groups, or every measured group at zero,
  // there is no comparison to report: NaN, like the peon ratioOf helper.
  expect(Number.isNaN(m.fairness.minMaxDateRatio)).toBe(true);
});
