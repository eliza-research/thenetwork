import { describe, expect, test } from "vitest";
import { activityLike } from "../src/plans.ts";

describe("sim-activitylike-substring", () => {
  test("sim-activitylike-substring", () => {
    { const p = { hidden: { interests: ["art"], skills: [], desires: [] } } as never; expect(activityLike(p, "start early")).toBe(0.1); expect(activityLike(p, "art")).toBe(1); }
    { const p = { hidden: { interests: ["climbing"], skills: [], desires: [] } } as never; expect(activityLike(p, "climbing night")).toBe(1); }
  });
});
