import { describe, expect, test } from "vitest";
import { interpolate } from "../src/attention.ts";

describe("interpolate with a NaN score", () => {
  const knots: [number, number][] = [[0, 0.1], [0.5, 0.5], [1, 0.9]];
  test("NaN calibrates to the lowest knot instead of the highest", () => {
    expect(interpolate(knots, NaN)).toBe(0.1);
  });
  test("finite and infinite scores keep their readings", () => {
    expect(interpolate(knots, 0.25)).toBeCloseTo(0.3);
    expect(interpolate(knots, Infinity)).toBe(0.9);
    expect(interpolate(knots, -Infinity)).toBe(0.1);
  });
});
