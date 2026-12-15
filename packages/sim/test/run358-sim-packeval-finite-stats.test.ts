import { describe, expect, test } from "vitest";
import { fmt, mean, se } from "../src/apps/slop/packEval.ts";

describe("sim-packeval-finite-stats", () => {
  test("sim-packeval-finite-stats", () => {
    { expect(mean([1, Number.NaN, 3])).toBe(2); expect(se([1, Number.POSITIVE_INFINITY, 3])).toBe(1); expect(fmt([0.5, Number.NaN])).not.toContain("NaN"); }
    { expect(mean([1, 3])).toBe(2); expect(fmt([0.5, 0.5])).toBe("0.50 ± 0.00"); }
  });
});
