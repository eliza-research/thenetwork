import { describe, expect, test } from "vitest";
import { detectCrews } from "../src/plans.ts";

describe("eng-detect-crews-unattended", () => {
  test("eng-detect-crews-unattended", () => {
    const outcome = { planId: "p1", activityId: "climbing", city: "nyc", at: 1000, attended: ["a"], positive: ["a", "b", "c"], recurringWant: [] } as never;
    expect(detectCrews([outcome], [], () => false)).toEqual([]);
    const real = { ...(outcome as object), attended: ["a", "b", "c"] } as never;
    expect(detectCrews([real], [], () => false)).toHaveLength(1);
    const cfg = { crews: { enabled: true, minMembers: 3, minPlans: 2, cadenceDays: 7 } } as never; const p1 = { ...(outcome as object), planId: "p1", at: 1000, attended: ["a", "b", "c"], positive: ["a", "b", "c"] } as never; const p2 = { ...(outcome as object), planId: "p2", at: 2000, attended: ["a", "b"], positive: ["a", "b", "c"] } as never; expect(detectCrews([p1, p2], [], () => false, cfg)).toEqual([]); const p2real = { ...(outcome as object), planId: "p2", at: 2000, attended: ["a", "b", "c"], positive: ["a", "b", "c"] } as never; expect(detectCrews([p1, p2real], [], () => false, cfg)).toHaveLength(1);
  });
});
