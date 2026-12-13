import { describe, expect, it } from "vitest";
import { clamp01 } from "../src/rng.ts";

describe("clamp01 non-finite input", () => {
  it("clamps NaN to 0 and infinities to the ends", () => {
    expect(clamp01(Number.NaN)).toBe(0);
    expect(clamp01(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clamp01(Number.NEGATIVE_INFINITY)).toBe(0);
  });
  it("still clamps finite values", () => {
    expect(clamp01(0.5)).toBe(0.5);
    expect(clamp01(-2)).toBe(0);
    expect(clamp01(2)).toBe(1);
  });
});
