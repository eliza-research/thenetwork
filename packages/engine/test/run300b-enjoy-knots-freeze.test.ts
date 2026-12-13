import { describe, expect, test } from "vitest";
import { DEFAULT_ENJOY_BY_CATEGORY, DEFAULT_ENJOY_KNOTS } from "../src/packs/network/calibrator.ts";

describe("enjoyment knot freeze", () => {
  test("knot lists, pairs and the category record are frozen", () => {
    expect(Object.isFrozen(DEFAULT_ENJOY_KNOTS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_ENJOY_KNOTS[0])).toBe(true);
    expect(Object.isFrozen(DEFAULT_ENJOY_BY_CATEGORY)).toBe(true);
    expect(Object.isFrozen(DEFAULT_ENJOY_BY_CATEGORY.social)).toBe(true);
    expect(Object.isFrozen(DEFAULT_ENJOY_BY_CATEGORY.social![0])).toBe(true);
    expect(() => (DEFAULT_ENJOY_KNOTS as unknown as unknown[]).push([1, 1])).toThrow();
    expect(DEFAULT_ENJOY_KNOTS[0]).toEqual([0.3, 0.424]);
  });
});
