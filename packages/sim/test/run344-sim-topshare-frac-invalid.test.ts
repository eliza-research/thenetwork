import { describe, expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

describe("sim-topshare-frac-invalid", () => {
  test("sim-topshare-frac-invalid", () => {
    { expect(topShare([5, 5], Number.NaN)).toBe(0.5); expect(topShare([5, 5], 2)).toBe(1); expect(topShare([5, Number.NaN, -5, 5], 0.5)).toBe(0.5); }
    { expect(topShare([10, 0, 0, 0], 0.25)).toBe(1); expect(topShare([], 0.5)).toBe(0); }
    { expect(topShare([10, 9, 8, 0, 0, 0, 0, 0], 0.25)).toBeCloseTo(19 / 27, 12); }
  });
});
