import { describe, expect, test } from "vitest";
import { startPlanRun } from "../src/plans.ts";
const plan = (over: Record<string, unknown> = {}) => ({ id: "plan1", activityId: "group_run", invited: ["a", "b", "c"], alternates: [], partner: false, quorum: 2, probeDeadline: 1000, window: { start: 10000, end: 11000 }, score: 0.5, category: "social", ...over }) as never;

describe("startPlanRun bench", () => {
  test("alternates already invited or duplicated are not benched", () => {
    const run = startPlanRun(plan({ alternates: ["b", "d", "d", "e"] }));
    expect(Object.keys(run.answers)).toEqual(["a", "b", "c"]);
    expect(run.bench).toEqual(["d", "e"]);
  });
  test("partner bench holds the second member once", () => {
    const run = startPlanRun(plan({ partner: true, invited: ["a", "b", "b"], alternates: ["b", "c"] }));
    expect(Object.keys(run.answers)).toEqual(["a"]);
    expect(run.bench).toEqual(["b", "c"]);
  });
});
