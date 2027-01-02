import { describe, expect, test } from "vitest";
import { medianOrNull } from "../src/stats.ts";

describe("medianOrNull", () => {
  test("even-count median of huge finite values stays finite", () => {
    expect(medianOrNull([1e308, 1e308])).toBe(1e308);
    expect(medianOrNull([-1e308, 1e308])).toBe(0);
  });
  test("ordinary medians unchanged", () => {
    expect(medianOrNull([1, 3])).toBe(2);
    expect(medianOrNull([5])).toBe(5);
    expect(medianOrNull([])).toBeNull();
  });
});
