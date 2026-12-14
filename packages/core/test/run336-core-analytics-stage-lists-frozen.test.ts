import { describe, expect, test } from "vitest";
import { CHURN_REASON_CODES, COHORT_HORIZONS, FUNNEL_STAGES } from "../src/analytics/types.ts";

describe("core-analytics-stage-lists-frozen", () => {
  test("core-analytics-stage-lists-frozen", () => {
    expect(Object.isFrozen(FUNNEL_STAGES)).toBe(true); expect(Object.isFrozen(CHURN_REASON_CODES)).toBe(true); expect(Object.isFrozen(COHORT_HORIZONS)).toBe(true);
    expect(FUNNEL_STAGES[0]).toBe("outreach_sent"); expect(COHORT_HORIZONS).toContain(30);
  });
});
