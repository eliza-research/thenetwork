import { describe, expect, test } from "vitest";
import { clamp01 } from "../src/rng.ts";

describe("clamp01", () => {
  test("a NaN score clamps to 0 instead of poisoning every comparison after it", () => {
    expect(clamp01(NaN)).toBe(0);
  });

  test("finite and infinite values keep their clamped meaning", () => {
    expect(clamp01(-0.5)).toBe(0);
    expect(clamp01(0.25)).toBe(0.25);
    expect(clamp01(1.5)).toBe(1);
    expect(clamp01(Infinity)).toBe(1);
    expect(clamp01(-Infinity)).toBe(0);
  });
});
