import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent, RECENT_MS, type SurfaceSignal } from "../src/surface.ts";

// spec/notificationDelivery.md, "Receive updates on a surface I use": a connected
// assistant receives updates only when the member chose it or recent use is clear.
describe("hasActiveLocalAgent", () => {
  const now = Date.UTC(2026, 11, 9, 12);
  const sig = (lastUsedAt?: number): SurfaceSignal => ({
    surface: "local_agent",
    active: true,
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
    acted: 0,
    ignored: 0,
    ignoredStreak: 0,
  });

  test("a grant that was never used is not active", () => {
    expect(hasActiveLocalAgent([sig()], now)).toBe(false);
  });

  test("recent use is active and stale use is not", () => {
    expect(hasActiveLocalAgent([sig(now - RECENT_MS + 1)], now)).toBe(true);
    expect(hasActiveLocalAgent([sig(now - RECENT_MS - 1)], now)).toBe(false);
  });
});
