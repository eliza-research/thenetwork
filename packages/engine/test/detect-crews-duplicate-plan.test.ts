import { describe, expect, test } from "vitest";
import { resolvePlans } from "../src/config.ts";
import { detectCrews, type PlanOutcomeRecord } from "../src/plans.ts";
const T0 = Date.UTC(2026, 10, 7, 18);
const outcome = (over: Partial<PlanOutcomeRecord> = {}): PlanOutcomeRecord => ({
  planId: "plan-1", activityId: "climbing", city: "nyc", at: T0,
  attended: ["a", "b", "c"], positive: ["a", "b", "c"], recurringWant: [], ...over,
});
describe("detectCrews duplicate plan records", () => {
  test("one plan listed twice does not meet minPlans=2", () => {
    const cfg = resolvePlans({ crews: { minPlans: 2 } });
    expect(detectCrews([outcome(), outcome()], [], () => false, cfg)).toEqual([]);
    expect(detectCrews([outcome(), outcome({ planId: "plan-2", at: T0 + 7 * 86_400_000 })], [], () => false, cfg)).toHaveLength(1);
  });
});
