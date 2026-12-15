import { describe, expect, test } from "vitest";
import { planItem } from "../src/plans.ts";

describe("eng-plan-item-nan-enjoy", () => {
  test("eng-plan-item-nan-enjoy", () => {
    const plan = { id: "p1", activityId: "group_run", invited: ["a", "b"], window: { start: 10000, end: 11000 }, probeDeadline: 1000, score: NaN, category: "social" } as never;
    expect(planItem(plan, "a" as never, { now: 0 }).enjoy).toBe(0);
    expect(planItem({ ...(plan as object), score: 0.5 } as never, "a" as never, { now: 0 }).enjoy).toBeGreaterThan(0);
  });
});
