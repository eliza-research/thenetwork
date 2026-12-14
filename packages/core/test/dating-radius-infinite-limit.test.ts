import { describe, expect, test } from "vitest";
import { withinMutualRadius } from "../src/dating-radius.ts";

describe("withinMutualRadius with a non-finite limit", () => {
  test("an infinite limit is not an unlimited radius", () => {
    expect(withinMutualRadius(5000, 0, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(false);
    expect(withinMutualRadius(5, 0, Number.POSITIVE_INFINITY, 10)).toBe(false);
    expect(withinMutualRadius(5, 0, 10, Number.POSITIVE_INFINITY)).toBe(false);
  });

  test("finite limits still decide as before", () => {
    expect(withinMutualRadius(9.5, 0.5, 10, 20)).toBe(true);
    expect(withinMutualRadius(10, 0.5, 10, 20)).toBe(false);
    expect(withinMutualRadius(0, 0, 0, 0)).toBe(true);
    expect(withinMutualRadius(5, 0, Number.NaN, 10)).toBe(false);
    expect(withinMutualRadius(5, 0, -1, 10)).toBe(false);
  });
});
