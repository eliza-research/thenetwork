import { describe, expect, test } from "vitest";
import { DEFAULT_ENJOY_BY_CATEGORY, DEFAULT_ENJOY_KNOTS } from "../src/packs/network/calibrator.ts";

describe("default enjoyment knots are frozen constants", () => {
  test("the shared knot tables cannot be mutated in place", () => {
    expect(Object.isFrozen(DEFAULT_ENJOY_KNOTS)).toBe(true);
    expect(DEFAULT_ENJOY_KNOTS.every((knot) => Object.isFrozen(knot))).toBe(true);
    expect(Object.isFrozen(DEFAULT_ENJOY_BY_CATEGORY)).toBe(true);
    for (const knots of Object.values(DEFAULT_ENJOY_BY_CATEGORY)) {
      expect(Object.isFrozen(knots)).toBe(true);
      expect(knots!.every((knot) => Object.isFrozen(knot))).toBe(true);
    }
    expect(() => DEFAULT_ENJOY_KNOTS.push([1, 1])).toThrow();
    expect(DEFAULT_ENJOY_KNOTS).toHaveLength(5);
  });
});
