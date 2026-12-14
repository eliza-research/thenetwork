import { describe, expect, test } from "vitest";
import { meanInterval, paired } from "../src/paired.ts";
describe("paired non-finite values", () => {
  test("a non-finite seed does not poison the whole comparison", () => {
    const p = paired([1, Number.NaN, 3], [2, 3, 4]);
    expect(p.n).toBe(2);
    expect(p.meanA).toBe(2);
    expect(p.meanB).toBe(3);
    expect(p.diff).toBe(1);
    expect(paired([1, Infinity], [2, 3]).n).toBe(1);
  });
  test("finite comparisons and mean intervals are unchanged", () => {
    expect(paired([1, 3], [2, 4]).diff).toBe(1);
    expect(meanInterval([1, 3])).toContain("2 per seed");
    expect(meanInterval([1, Number.NaN, 3])).toContain("2 per seed");
    expect(meanInterval([1, Number.NaN, 3])).toContain("n 2 seeds");
  });
});
