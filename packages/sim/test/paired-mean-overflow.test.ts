import { describe, expect, test } from "vitest";
import { meanInterval, paired } from "../src/paired.ts";

describe("paired means of large finite values", () => {
  test("the mean of two 1e308 values is 1e308, not Infinity", () => {
    const p = paired([1e308, 1e308], [1e308, 1e308]);
    expect(p.meanA).toBe(1e308);
    expect(p.meanB).toBe(1e308);
    expect(p.diff).toBe(0);
  });

  test("meanInterval reports the large mean instead of an unmeasured dash", () => {
    expect(meanInterval([1e308, 1e308])).toContain("1e+308 per seed");
  });

  test("ordinary means are unchanged", () => {
    expect(paired([1, 2, 3], [2, 4, 6]).meanA).toBe(2);
    expect(meanInterval([2, 4])).toContain("3 per seed");
  });
});
