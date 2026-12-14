import { describe, expect, test } from "vitest";
import { chooSiowShrinkageWeight, lorenz } from "../src/policy.ts";

describe("policy fairness helpers", () => {
  test("lorenz ignores non-finite samples instead of NaN-poisoning the curve", () => {
    expect(lorenz([0, 10], 2)).toEqual([0, 1]);
    expect(lorenz([1, NaN, 3], 2)).toEqual([0.25, 1]);
    expect(lorenz([1, 2], NaN)).toHaveLength(10);
    expect(lorenz([], 3)).toEqual([0, 0, 0]);
  });

  test("shrinkage weight is finite for non-finite counts", () => {
    expect(chooSiowShrinkageWeight(NaN)).toBe(0);
    expect(chooSiowShrinkageWeight(Infinity)).toBe(0);
    expect(chooSiowShrinkageWeight(20)).toBe(1);
    expect(chooSiowShrinkageWeight(6)).toBe(0);
  });
});
