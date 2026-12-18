import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent, RECENT_MS, score, type SurfaceSignal } from "../src/surface.ts";

// spec/notificationDelivery.md, "Receive updates on a surface I use": a connected
// assistant receives updates only when the member chose it or recent use is clear.
describe("hasActiveLocalAgent", () => {
  const now = Date.UTC(2026, 11, 9, 12);
  const sig = (lastUsedAt?: number, active = true): SurfaceSignal => ({
    surface: "local_agent",
    active,
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
    acted: 0,
    ignored: 0,
    ignoredStreak: 0,
  });

  test("a grant that was never used is not active", () => {
    expect(hasActiveLocalAgent([sig()], now)).toBe(false);
  });

  test("a future last-used stamp is not recent use", () => {
    const future = now + 365 * 24 * 60 * 60 * 1000;
    expect(hasActiveLocalAgent([sig(future)], now)).toBe(false);
    expect(score(sig(future), now)).toBe(score(sig(), now));
    expect(hasActiveLocalAgent([sig(now)], now)).toBe(true);
    expect(score(sig(now), now)).toBeGreaterThan(score(sig(), now));
  });

  test("a second local-agent grant counts when the first is stale or inactive", () => {
    expect(hasActiveLocalAgent([sig(now - RECENT_MS - 1), sig(now)], now)).toBe(true);
    expect(hasActiveLocalAgent([sig(now, false), sig(now)], now)).toBe(true);
    expect(hasActiveLocalAgent([sig(now - RECENT_MS - 1), sig()], now)).toBe(false);
  });

  test("recent use is active and stale use is not", () => {
    expect(hasActiveLocalAgent([sig(now - RECENT_MS + 1)], now)).toBe(true);
    expect(hasActiveLocalAgent([sig(now - RECENT_MS - 1)], now)).toBe(false);
  });
});
