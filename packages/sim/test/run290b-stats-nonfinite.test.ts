import { describe, expect, it } from "vitest";
import { safeDiv, sigmoid } from "../src/stats.ts";
describe("sim stats non-finite inputs", () => {
  it("bounds sigmoid and safeDiv", () => {
    expect(sigmoid(Number.NaN)).toBe(0.5);
    expect(sigmoid(0)).toBe(0.5);
    expect(sigmoid(Infinity)).toBe(1);
    expect(safeDiv(Number.NaN, 1)).toBe(0);
    expect(safeDiv(Infinity, Infinity)).toBe(0);
    expect(safeDiv(1, 4)).toBe(0.25);
  });
});
