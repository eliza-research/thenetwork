import { describe, expect, test } from "vitest";
import { keywordMatcherN } from "../src/apps/career/baselines.ts";

describe("keywordMatcherN weekly cap", () => {
  test("a negative, fractional or non-finite cap is refused, not sliced with", () => {
    for (const perWeek of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => keywordMatcherN(perWeek)).toThrow(/non-negative safe integer/);
    }
  });

  test("a whole cap is kept as the weekly cap", () => {
    expect(keywordMatcherN(0).weeklyCap).toBe(0);
    expect(keywordMatcherN(3).weeklyCap).toBe(3);
  });
});
