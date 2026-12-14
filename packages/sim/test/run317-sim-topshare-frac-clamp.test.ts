import { describe, expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

describe("sim-topshare-frac-clamp", () => {
  test("sim-topshare-frac-clamp", () => {
    expect(topShare([10, 1, 1], Number.NaN)).toBeCloseTo(10 / 12);
    expect(topShare([10, 1, 1], -1)).toBe(0);
    expect(topShare([10, 1, 1], 2)).toBe(1);
  });
});
