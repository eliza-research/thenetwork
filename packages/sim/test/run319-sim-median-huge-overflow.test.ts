import { describe, expect, test } from "vitest";
import { median } from "../src/stats.ts";

describe("sim-median-huge-overflow", () => {
  test("sim-median-huge-overflow", () => {
    expect(median([1e308, 1e308])).toBe(1e308);
    expect(median([-1e308, 1e308])).toBe(0);
    expect(median([1, 3])).toBe(2);
  });
});
