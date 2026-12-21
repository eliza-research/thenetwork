import { describe, expect, test } from "vitest";
import { withinMutualRadius } from "../src/love-radius.ts";

describe("withinMutualRadius with a negative distance or margin", () => {
  test("a negative margin cannot shrink a distance into both limits", () => {
    expect(withinMutualRadius(50, -45, 10, 10)).toBe(false);
  });

  test("a negative distance never fits", () => {
    expect(withinMutualRadius(-5, 0, 10, 10)).toBe(false);
  });

  test("a non-finite distance or margin never fits", () => {
    expect(withinMutualRadius(Number.NaN, 0, 10, 10)).toBe(false);
    expect(withinMutualRadius(5, Number.NaN, 10, 10)).toBe(false);
    expect(withinMutualRadius(5, Number.POSITIVE_INFINITY, 10, 10)).toBe(false);
  });

  test("non-finite limits or overflowing distance+margin fail closed", () => {
    expect(withinMutualRadius(10, 0, Number.POSITIVE_INFINITY, 20)).toBe(false);
    expect(withinMutualRadius(10, 0, 20, Number.POSITIVE_INFINITY)).toBe(false);
    expect(withinMutualRadius(10, 0, Number.NaN, 20)).toBe(false);
    expect(withinMutualRadius(Number.MAX_VALUE, Number.MAX_VALUE, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(false);
    expect(withinMutualRadius(Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE)).toBe(false);
  });

  test("ordinary distances still compare against both limits, boundary included", () => {
    expect(withinMutualRadius(10, 0, 10, 10)).toBe(true);
    expect(withinMutualRadius(9.5, 0.5, 10, 20)).toBe(true);
    expect(withinMutualRadius(10, 0.5, 10, 20)).toBe(false);
    expect(withinMutualRadius(0, 0, 0, 0)).toBe(true);
  });
});
