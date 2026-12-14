import { describe, expect, test } from "vitest";
import { median } from "../src/stats.ts";

describe("sim-median-nonfinite", () => {
  test("sim-median-nonfinite", () => {
    expect(median([1, Number.NaN, 3])).toBe(2);
    expect(median([Number.NaN], 7)).toBe(7);
    expect(median([1, 2])).toBe(1.5);
  });
});
