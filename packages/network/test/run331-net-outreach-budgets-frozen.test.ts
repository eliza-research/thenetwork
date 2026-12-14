import { describe, expect, test } from "vitest";
import { LANE_BUDGETS, PRD_BUDGETS } from "../src/outreach.ts";

describe("net-outreach-budgets-frozen", () => {
  test("net-outreach-budgets-frozen", () => {
    expect(Object.isFrozen(PRD_BUDGETS)).toBe(true); expect(Object.isFrozen(PRD_BUDGETS.open)).toBe(true); expect(Object.isFrozen(LANE_BUDGETS)).toBe(true); expect(Object.isFrozen(LANE_BUDGETS.plan)).toBe(true);
    expect(PRD_BUDGETS.paused.n).toBe(0); expect(LANE_BUDGETS.plan.n).toBeGreaterThan(0);
  });
});
