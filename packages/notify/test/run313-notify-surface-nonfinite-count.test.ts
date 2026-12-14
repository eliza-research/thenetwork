import { describe, expect, test } from "vitest";
import { score } from "../src/surface.ts";

describe("notify-surface-nonfinite-count", () => {
  test("notify-surface-nonfinite-count", () => {
    expect(score({ surface: "claude", active: true, acted: NaN, ignored: Infinity, ignoredStreak: 0 }, 0)).toBe(1);
    expect(score({ surface: "claude", active: true, acted: 2, ignored: 1, ignoredStreak: 0 }, 0)).toBe(5);
  });
});
