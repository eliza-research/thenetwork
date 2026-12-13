import { describe, expect, test } from "vitest";
import { resolveDelivery, score, type SurfaceSignal } from "../src/surface.ts";
const sig = (over: Partial<SurfaceSignal>): SurfaceSignal => ({ surface: "claude", active: true, acted: 0, ignored: 0, ignoredStreak: 0, ...over });
describe("surface counts", () => {
  test("fractional, negative and NaN counts do not throw or inflate", () => {
    const now = Date.UTC(2026, 11, 9, 12);
    expect(score(sig({ acted: 0.5, ignored: -5 }), now)).toBe(1);
    expect(score(sig({ acted: Number.NaN, ignored: Number.NaN }), now)).toBe(1);
    const delivery = resolveDelivery({ channel: "sms" }, [sig({ acted: 5, ignoredStreak: Number.NaN })], now);
    expect(delivery.mode).toBe("thread");
  });
});
