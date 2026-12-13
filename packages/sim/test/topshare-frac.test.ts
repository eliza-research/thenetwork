import { describe, expect, it } from "vitest";
import { topShare } from "../src/stats.ts";
describe("topShare fraction", () => {
  it("a zero, negative or non-finite fraction has no share", () => {
    expect(topShare([10, 1], 0)).toBe(0);
    expect(topShare([10, 1], -1)).toBe(0);
    expect(topShare([10, 1], Number.NaN)).toBe(0);
    expect(topShare([10, 1], 0.5)).toBeCloseTo(10 / 11);
    expect(topShare([10, 1], 2)).toBe(1);
  });
});
