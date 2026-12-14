import { describe, expect, test } from "vitest";
import { median } from "../src/stats.ts";

describe("sim-median-empty-nonfinite", () => {
  test("sim-median-empty-nonfinite", () => {
    expect(median([], Number.NaN)).toBe(0); expect(median([], Number.POSITIVE_INFINITY)).toBe(0);
    expect(median([], 7)).toBe(7); expect(median([1, 3])).toBe(2);
  });
});
