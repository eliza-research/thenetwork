import { describe, expect, test } from "vitest";
import { meanInterval, paired } from "../src/paired.ts";

describe("paired means of large finite values", () => {
  test("identical large values mean to themselves, not Infinity", () => {
    const p = paired([1e308, 1e308], [1e308, 1e308]);
    expect(p.meanA).toBe(1e308);
    expect(p.meanB).toBe(1e308);
    expect(p.diff).toBe(0);
    expect(p.sd).toBe(0);
  });
  test("meanInterval reports the large mean instead of a dash", () => {
    expect(meanInterval([1e308, 1e308])).toContain("1e+308 per seed");
  });
  test("ordinary means are unchanged", () => {
    expect(paired([1, 2, 3], [2, 4, 6]).meanA).toBe(2);
  });
});
