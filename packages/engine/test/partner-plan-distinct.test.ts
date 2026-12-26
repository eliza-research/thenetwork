import { describe, expect, test } from "vitest";
import { partnerPlanFor } from "../src/plans.ts";
const plan = () => ({
  id: "plan1", activityId: "group_run", invited: ["a", "b", "c"], alternates: [], partner: false,
  quorum: 2, probeDeadline: 1000, window: { start: 100000, end: 101000 }, score: 0.5,
  category: "social", u: {}, familiar: {},
}) as never;
describe("partnerPlanFor distinct pair", () => {
  test("same member twice is refused, distinct pair works", () => {
    expect(() => partnerPlanFor(plan(), ["a", "a"] as never, 1000)).toThrow(RangeError);
    const out = partnerPlanFor(plan(), ["a", "b"] as never, 1000);
    expect(out.invited).toEqual(["a", "b"]);
    expect(out.partner).toBe(true);
  });
});
