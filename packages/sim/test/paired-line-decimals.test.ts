import { describe, expect, test } from "vitest";
import { pairedLine } from "../src/paired.ts";

describe("pairedLine decimals", () => {
  test("a decimal count outside [0, 100] or fractional is refused", () => {
    expect(() => pairedLine([1, 2], [2, 4], -1)).toThrow(RangeError);
    expect(() => pairedLine([1, 2], [2, 4], 101)).toThrow(RangeError);
    expect(() => pairedLine([1, 2], [2, 4], 1.5)).toThrow(RangeError);
    expect(() => pairedLine([1, 2], [2, 4], Number.NaN)).toThrow(RangeError);
  });
  test("ordinary decimal counts are unchanged", () => {
    expect(pairedLine([1, 2], [2, 4], 2)).toContain("mean 1.5");
    expect(pairedLine([1, 2], [2, 4], 0)).toContain("mean 2");
    expect(pairedLine([1, 2], [2, 4])).toContain("(n 2)");
  });
});
