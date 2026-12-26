import { describe, expect, test } from "vitest";
import { leastMiseryUtility } from "../src/group.ts";

describe("leastMiseryUtility bad readings", () => {
  test("non-finite fit and pairs stay finite and in range", () => {
    expect(leastMiseryUtility(NaN, [0.5])).toBe(0);
    expect(leastMiseryUtility(Infinity, [0.5])).toBe(0);
    expect(leastMiseryUtility(2, [1])).toBeLessThanOrEqual(1);
    expect(Number.isFinite(leastMiseryUtility(0.8, [NaN]))).toBe(true);
  });
  test("ordinary inputs still score", () => {
    expect(leastMiseryUtility(1, [1])).toBe(1);
    expect(leastMiseryUtility(0.5, [])).toBe(0.25);
  });
});
