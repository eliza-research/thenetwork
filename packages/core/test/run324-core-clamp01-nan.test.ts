import { describe, expect, test } from "vitest";
import { clamp01 } from "../src/rng.ts";

describe("core-clamp01-nan", () => {
  test("core-clamp01-nan", () => {
    expect(clamp01(Number.NaN)).toBe(0);
    expect(clamp01(1.5)).toBe(1);
    expect(clamp01(-0.5)).toBe(0);
    expect(clamp01(0.25)).toBe(0.25);
  });
});
