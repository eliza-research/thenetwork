import { describe, expect, test } from "vitest";
import { DEFAULT_ENJOY_BY_CATEGORY, DEFAULT_ENJOY_KNOTS } from "../src/packs/network/calibrator.ts";

describe("calibrator-knots-freeze", () => {
  test("calibrator-knots-freeze", () => {
    expect(Object.isFrozen(DEFAULT_ENJOY_KNOTS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_ENJOY_KNOTS[0])).toBe(true);
    expect(Object.isFrozen(DEFAULT_ENJOY_BY_CATEGORY.social)).toBe(true);
  });
});
