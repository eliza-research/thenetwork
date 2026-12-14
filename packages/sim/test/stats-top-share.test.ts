import { describe, expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

describe("topShare fraction bounds", () => {
  test("a zero, negative or non-finite fraction selects nobody", () => {
    expect(topShare([3, 1], 0)).toBe(0);
    expect(topShare([3, 1], -0.1)).toBe(0);
    expect(topShare([3, 1], Number.NaN)).toBe(0);
    expect(topShare([3, 1], Number.POSITIVE_INFINITY)).toBe(0);
  });
  test("positive fractions keep the at-least-one rule and cap at everyone", () => {
    expect(topShare([2, 1, 1], 0.1)).toBe(0.5);
    expect(topShare([3, 1], 0.5)).toBe(0.75);
    expect(topShare([3, 1], 2)).toBe(1);
    expect(topShare([], 0.5)).toBe(0);
  });
});
