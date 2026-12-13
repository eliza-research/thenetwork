import { describe, expect, test } from "vitest";
import { TAG_DELTA_CAP_BY_LANE } from "../src/tags/affinity.ts";

describe("tag delta cap freeze", () => {
  test("the per-lane caps are frozen", () => {
    expect(Object.isFrozen(TAG_DELTA_CAP_BY_LANE)).toBe(true);
    expect(() => (TAG_DELTA_CAP_BY_LANE as Record<string, number>).Date = 1000).toThrow();
    expect(TAG_DELTA_CAP_BY_LANE.Date).toBe(80);
  });
});
