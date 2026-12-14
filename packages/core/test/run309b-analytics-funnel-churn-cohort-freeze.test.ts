import { describe, expect, test } from "vitest";
import { CHURN_REASON_CODES, COHORT_HORIZONS, FUNNEL_STAGES } from "../src/analytics/types.ts";

describe("analytics funnel/churn/cohort tables", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FUNNEL_STAGES)).toBe(true);
    expect(Object.isFrozen(CHURN_REASON_CODES)).toBe(true);
    expect(Object.isFrozen(COHORT_HORIZONS)).toBe(true);
  });
});
