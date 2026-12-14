import { describe, expect, test } from "vitest";
import { binomCdf } from "../src/apps/peon/audit.ts";

describe("binomCdf impossible inputs", () => {
  test("a probability or count outside the binomial domain reads as no evidence", () => {
    expect(binomCdf(2, 3, 1.5)).toBe(1);
    expect(binomCdf(2, 3, -0.5)).toBe(1);
    expect(binomCdf(2, 3, Number.NaN)).toBe(1);
    expect(binomCdf(Number.NaN, 3, 0.5)).toBe(1);
    expect(binomCdf(2, -1, 0.5)).toBe(1);
    expect(binomCdf(2, Number.POSITIVE_INFINITY, 0.5)).toBe(1);
  });

  test("ordinary and fractional counts keep the binomial value", () => {
    expect(binomCdf(0, 3, 0.5)).toBeCloseTo(0.125);
    expect(binomCdf(1.5, 3, 0.5)).toBeCloseTo(0.5);
    expect(binomCdf(2, 3.5, 0.5)).toBeCloseTo(0.875);
    expect(binomCdf(-1, 3, 0.5)).toBe(0);
    expect(binomCdf(2, 3, 0)).toBe(1);
    expect(binomCdf(2, 3, 1)).toBe(0);
  });
});
