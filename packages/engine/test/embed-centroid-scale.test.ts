import { describe, expect, test } from "vitest";
import { centroid } from "../src/embed.ts";

describe("centroid scale", () => {
  test("huge finite vectors give a unit centroid, not NaN", () => {
    expect(centroid([[1e308, 0], [1e308, 0]], 2)).toEqual([1, 0]);
    const c = centroid([[1e308, 1e308]], 2);
    expect(c[0]).toBeCloseTo(Math.SQRT1_2);
    expect(c[1]).toBeCloseTo(Math.SQRT1_2);
  });
  test("tiny finite vectors are still normalized", () => {
    expect(centroid([[1e-200, 0]], 2)).toEqual([1, 0]);
    const tiny = centroid([[3e-200, 4e-200]], 2);
    expect(tiny[0]).toBeCloseTo(0.6);
    expect(tiny[1]).toBeCloseTo(0.8);
  });
  test("ordinary and empty inputs are unchanged", () => {
    const ordinary = centroid([[3, 4]], 2);
    expect(ordinary[0]).toBeCloseTo(0.6);
    expect(ordinary[1]).toBeCloseTo(0.8);
    expect(centroid([], 2)).toEqual([0, 0]);
    expect(centroid([[Number.NaN, 0]], 2)).toEqual([0, 0]);
  });
});
