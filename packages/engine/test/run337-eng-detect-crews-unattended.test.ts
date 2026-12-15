import { describe, expect, test } from "vitest";
import { detectCrews } from "../src/plans.ts";

describe("eng-detect-crews-unattended", () => {
  test("eng-detect-crews-unattended", () => {
    const outcome = { planId: "p1", activityId: "climbing", city: "nyc", at: 1000, attended: ["a"], positive: ["a", "b", "c"], recurringWant: [] } as never;
    expect(detectCrews([outcome], [], () => false)).toEqual([]);
    const real = { ...(outcome as object), attended: ["a", "b", "c"] } as never;
    expect(detectCrews([real], [], () => false)).toHaveLength(1);
  });
});
