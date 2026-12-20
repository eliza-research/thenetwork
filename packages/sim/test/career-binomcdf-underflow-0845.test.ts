import { describe, expect, test } from "vitest";
import { binomCdf } from "../src/apps/career/audit.ts";

describe("career audit binomCdf", () => {
  test("does not underflow at the mean for large n", () => {
    const atMean = binomCdf(5000, 10000, 0.5);
    expect(atMean).toBeGreaterThan(0.49);
    expect(atMean).toBeLessThan(0.52);
  });
  test("endpoints read as the whole distribution", () => {
    expect(binomCdf(10, 10, 1)).toBe(1);
    expect(binomCdf(0, 10, 0)).toBe(1);
    expect(binomCdf(-1, 10, 0.5)).toBe(0);
    expect(binomCdf(2, 4, 0.5)).toBeCloseTo(0.6875, 10);
  });
});
