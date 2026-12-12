import { describe, expect, test } from "vitest";
import { sampleLaplace } from "../src/model-flywheel.ts";

const rng = (v: number) => ({ next: () => v }) as never;

describe("sampleLaplace bounds", () => {
  test("non-finite or non-positive scale throws instead of returning NaN noise", () => {
    for (const scale of [NaN, Infinity, 0, -1]) {
      expect(() => sampleLaplace(rng(0.75), scale)).toThrow(RangeError);
    }
    expect(() => sampleLaplace(rng(NaN), 1)).toThrow(RangeError);
  });

  test("normal draws stay finite and symmetric around the median draw", () => {
    expect(sampleLaplace(rng(0.5), 2)).toBe(0);
    const hi = sampleLaplace(rng(0.75), 2);
    const lo = sampleLaplace(rng(0.25), 2);
    expect(Number.isFinite(hi)).toBe(true);
    expect(hi).toBeCloseTo(-lo);
    expect(Number.isFinite(sampleLaplace(rng(1), 1))).toBe(true);
    expect(Number.isFinite(sampleLaplace(rng(0), 1))).toBe(true);
  });
});
