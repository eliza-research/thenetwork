import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent, type SurfaceSignal } from "../src/surface.ts";

const sig = (active: boolean, lastUsedAt: number): SurfaceSignal => ({
  surface: "local_agent", active, lastUsedAt, acted: 1, ignored: 0, ignoredStreak: 0,
});

describe("hasActiveLocalAgent", () => {
  test("a second usable local-agent signal counts", () => {
    const now = Date.UTC(2026, 11, 9, 12);
    expect(hasActiveLocalAgent([sig(false, now), sig(true, now)], now)).toBe(true);
    expect(hasActiveLocalAgent([sig(false, now)], now)).toBe(false);
  });
});
