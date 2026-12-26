import { describe, expect, test } from "vitest";
import { planItem } from "../src/plans.ts";
const plan = (over: Record<string, unknown> = {}) => ({ id: "plan1", activityId: "group_run", invited: ["a", "b", "c"], alternates: [], partner: false, quorum: 2, probeDeadline: 1000, window: { start: 10000, end: 11000 }, score: 0.5, category: "social", ...over }) as never;

describe("planItem accept sanitisation", () => {
  test("non-finite accept falls back and out-of-range clamps", () => {
    const p = plan({ invited: ["a", "b", "b"] });
    const nan = planItem(p, "a" as never, { now: 0, accept: NaN });
    expect(Number.isFinite(nan.accept)).toBe(true);
    expect(nan.accept).toBeGreaterThanOrEqual(0);
    expect(nan.accept).toBeLessThanOrEqual(1);
    expect(nan.others).toEqual(["b"]);
    expect(planItem(p, "a" as never, { now: 0, accept: 2 }).accept).toBe(1);
    expect(planItem(p, "a" as never, { now: 0, accept: -1 }).accept).toBe(0);
  });
});
