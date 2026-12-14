import { describe, expect, test } from "vitest";
import { pct } from "./sim/scale.ts";

describe("scale pct impossible counts", () => {
  test("a count above its total, below zero or unreadable prints no percentage", () => {
    expect(pct(5, 4)).toBe("-");
    expect(pct(-1, 4)).toBe("-");
    expect(pct(Number.NaN, 4)).toBe("-");
    expect(pct(1, -4)).toBe("-");
  });

  test("ordinary shares keep their percentage", () => {
    expect(pct(1, 4)).toBe("25.0%");
    expect(pct(0, 4)).toBe("0.0%");
    expect(pct(4, 4)).toBe("100.0%");
    expect(pct(0, 0)).toBe("-");
  });
});
