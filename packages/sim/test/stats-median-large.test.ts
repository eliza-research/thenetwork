import { describe, expect, test } from "vitest";
import { median, medianOrNull } from "../src/stats.ts";

describe("median of large finite values", () => {
  test("identical large finite middles median to themselves, not Infinity", () => {
    expect(medianOrNull([1e308, 1e308])).toBe(1e308);
    expect(median([1e308, 1e308, 1e308, 1e308])).toBe(1e308);
    expect(medianOrNull([-1e308, 1e308])).toBe(0);
    expect(medianOrNull([1, 3])).toBe(2);
  });
});
