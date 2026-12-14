import { describe, expect, test } from "vitest";
import { planItem } from "../src/plans.ts";

const plan = (score: number) => ({ id: "plan1", activityId: "group_run", invited: ["a", "b"], alternates: [], partner: false, quorum: 2, probeDeadline: 1000, window: { start: 10000, end: 11000 }, score, category: "social" }) as never;

describe("planItem enjoy unknown score", () => {
  test("a non-finite plan score still yields a finite enjoy value", () => {
    for (const score of [NaN, Infinity, -Infinity]) {
      const item = planItem(plan(score), "a" as never, { now: 0 });
      expect(Number.isFinite(item.enjoy)).toBe(true);
      expect(item.enjoy).toBeGreaterThanOrEqual(0);
      expect(item.enjoy).toBeLessThanOrEqual(1);
    }
  });
  test("a finite plan score keeps its enjoy value in range", () => {
    const item = planItem(plan(0.5), "a" as never, { now: 0 });
    expect(item.enjoy).toBeGreaterThan(0);
    expect(item.enjoy).toBeLessThanOrEqual(1);
  });
});
