import { describe, expect, it } from "vitest";
import { interpolate } from "../src/attention.ts";
describe("interpolate knots", () => {
  it("sorts knots and ignores non-finite points", () => {
    expect(interpolate([[1, 1], [0, 0]], 0.5)).toBe(0.5);
    expect(interpolate([[0, 0], [1, Number.NaN], [2, 2]], 1)).toBe(1);
    expect(interpolate([], Number.NaN)).toBe(0);
  });
});
