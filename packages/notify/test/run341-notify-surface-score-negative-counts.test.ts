import { describe, expect, test } from "vitest";
import { score } from "../src/surface.ts";

describe("notify-surface-score-negative-counts", () => {
  test("notify-surface-score-negative-counts", () => {
    const sig = (acted: number, ignored: number) => ({ surface: "claude", active: true, acted, ignored, ignoredStreak: 0 }) as never; expect(score(sig(-3, -2), 10000)).toBe(score(sig(0, 0), 10000));
    expect(score(sig(2, 0), 10000)).toBeGreaterThanOrEqual(score(sig(0, 0), 10000));
  });
});
