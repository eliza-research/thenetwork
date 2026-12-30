import { describe, expect, test } from "vitest";
import { meanInterval, paired, pairedLine } from "../src/paired.ts";

describe("meanInterval with no observations", () => {
  test("an empty sample reports no mean, not a measured zero", () => {
    expect(meanInterval([])).toBe("- per seed (95% CI - to -, n 0 seeds)");
  });

  test("paired and pairedLine report no mean on empty samples too", () => {
    const p = paired([], []);
    expect(p.meanA).toBeNaN();
    expect(p.meanB).toBeNaN();
    expect(p.diff).toBeNaN();
    expect(pairedLine([], [])).toContain("mean - (A -, B -)");
  });

  test("non-empty samples read as before", () => {
    expect(meanInterval([2])).toBe("2 per seed (95% CI - to -, n 1 seeds)");
    expect(meanInterval([1, 3])).toBe("2 per seed (95% CI -10.71 to 14.71, n 2 seeds)");
    expect(meanInterval([0, 0])).toBe("0 per seed (95% CI 0 to 0, n 2 seeds)");
  });
});
