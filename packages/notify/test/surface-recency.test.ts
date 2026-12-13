import { describe, expect, test } from "vitest";
import { hasActiveLocalAgent, resolveDelivery, type SurfaceSignal } from "../src/surface.ts";
const sig = (surface: SurfaceSignal["surface"], lastUsedAt?: number): SurfaceSignal => ({
  surface, active: true, ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
  acted: 5, ignored: 0, ignoredStreak: 0,
});
describe("surface recency", () => {
  test("future last use is not recent and assistants dedupe", () => {
    const now = Date.UTC(2026, 11, 9, 12);
    expect(hasActiveLocalAgent([sig("local_agent", now + 60_000)], now)).toBe(false);
    const delivery = resolveDelivery({ channel: "sms", explicit: "claude" }, [sig("claude", now), sig("claude", now), sig("grok", now)], now);
    if (delivery.mode === "button_page") {
      expect(delivery.assistants.filter(a => a === "claude")).toHaveLength(1);
    }
  });
});
