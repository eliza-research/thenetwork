import { describe, expect, test } from "vitest";
import { meanInterval, paired } from "../src/paired.ts";

describe("paired statistics with huge finite values", () => {
  test("means and sd stay finite instead of overflowing", () => {
    const p = paired([1e308, 1e308], [1e308, 1e308]);
    expect(p.meanA).toBe(1e308);
    expect(p.diff).toBe(0);
    const q = paired([1e308, -1e308], [0, 0]);
    expect(Number.isFinite(q.sd)).toBe(true);
    expect(meanInterval([1e308, 1e308])).not.toContain("- per");
    expect(paired([2, 4], [3, 5]).meanA).toBe(3);
  });
});
