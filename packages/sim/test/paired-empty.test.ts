import { describe, expect, it } from "vitest";
import { paired } from "../src/paired.ts";
describe("paired empty input", () => {
  it("throws instead of reporting a zero diff", () => {
    expect(() => paired([], [])).toThrow(RangeError);
    expect(paired([1, 2], [2, 4]).diff).toBe(1.5);
  });
});
