import { describe, expect, test } from "vitest";
import { checkPlanDeadline, startPlanRun } from "../src/plans.ts";
const plan = (over: Record<string, unknown> = {}) => ({ id: "plan1", activityId: "group_run", invited: ["a", "b", "c"], alternates: [], partner: false, quorum: 2, probeDeadline: 1000, window: { start: 10000, end: 11000 }, score: 0.5, category: "social", ...over }) as never;

describe("checkPlanDeadline non-finite now", () => {
  test("NaN and Infinity do not close the run", () => {
    const run = startPlanRun(plan());
    for (const now of [NaN, Infinity, -Infinity]) {
      const out = checkPlanDeadline(run, now);
      expect(out.action).toEqual({ kind: "none" });
      expect(out.run.stage).toBe("probing");
    }
    expect(checkPlanDeadline(run, 1000).run.stage).toBe("closed");
  });
});
