import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-detect-gaming-nonfinite-now", () => {
  test("capital-detect-gaming-nonfinite-now", () => {
    expect(() => detectGaming([], Number.NaN)).toThrow(RangeError); expect(() => detectGaming([], Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(detectGaming([], 1000)).toEqual([]);
  });
});
