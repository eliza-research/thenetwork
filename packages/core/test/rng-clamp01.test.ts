import { describe, expect, test } from "vitest";
import { clamp01 } from "../src/rng.ts";

describe("clamp01", () => {
  test("passes through values inside [0, 1] and clamps outside values", () => {
    expect(clamp01(0)).toBe(0);
    expect(clamp01(0.5)).toBe(0.5);
    expect(clamp01(1)).toBe(1);
    expect(clamp01(-0.2)).toBe(0);
    expect(clamp01(1.7)).toBe(1);
    expect(clamp01(Infinity)).toBe(1);
    expect(clamp01(-Infinity)).toBe(0);
  });

  test("reads NaN as 0 instead of propagating it", () => {
    expect(clamp01(NaN)).toBe(0);
  });
});
