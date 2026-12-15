import { describe, expect, test } from "vitest";
import { score } from "../src/surface.ts";

describe("notify-score-null-signal", () => {
  test("notify-score-null-signal", () => {
    { expect(score(null as never, 10000)).toBe(0); }
    { const sig = { surface: "claude", active: true, acted: 2, ignored: 0, ignoredStreak: 0 } as never; expect(score(sig, 10000)).toBeGreaterThanOrEqual(0); }
    { expect(score({} as never, 10000)).toBe(0); expect(score([] as never, 10000)).toBe(0); }
    { expect(score({ acted: Number.NaN, ignored: 0, active: true } as never, 10000)).toBe(0); }
  });
});
