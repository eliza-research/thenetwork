import { describe, expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

describe("topShare fraction bounds", () => {
  test("a zero, negative or non-finite fraction takes none of the total", () => {
    expect(topShare([10, 1, 1], 0)).toBe(0);
    expect(topShare([10, 1, 1], -0.5)).toBe(0);
    expect(topShare([10, 1, 1], NaN)).toBe(0);
  });

  test("positive fractions read as before, capped at the whole total", () => {
    expect(topShare([10, 1, 1])).toBeCloseTo(10 / 12);
    expect(topShare([10, 1, 1], 1)).toBe(1);
    expect(topShare([10, 1, 1], 2)).toBe(1);
    expect(topShare([], 0.5)).toBe(0);
  });
});
