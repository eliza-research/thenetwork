import { describe, expect, test } from "vitest";
import { meanInterval } from "../src/paired.ts";

describe("sim-meaninterval-nonfinite", () => {
  test("sim-meaninterval-nonfinite", () => {
    { expect(meanInterval([1, Number.NaN, 3], "  ")).toContain("2.00 per seed"); expect(meanInterval([1, Number.NaN, 3])).toContain("n 2 seeds"); }
    { expect(meanInterval([1, 3])).toContain("2.00 per seed"); expect(meanInterval([2, 4], "run")).toContain("3.00 per run"); }
  });
});
