import { describe, expect, test } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

describe("resolveDelivery channel score", () => {
  const now = Date.UTC(2026, 11, 13, 12);
  const channel: SurfaceSignal = {
    surface: "imessage", active: false, lastUsedAt: now, acted: 1, ignored: 0, ignoredStreak: 0,
  };
  const claude = (acted: number): SurfaceSignal => ({
    surface: "claude", active: true, acted, ignored: 0, ignoredStreak: 0,
  });

  test("assistant with only a one-point lead over the channel does not win", () => {
    expect(resolveDelivery({ channel: "imessage" }, [channel, claude(2)], now))
      .toEqual({ mode: "thread", reason: "no_clear_leader" });
  });

  test("assistant with a clear lead still wins", () => {
    expect(resolveDelivery({ channel: "imessage" }, [channel, claude(3)], now))
      .toEqual({ mode: "deeplink", assistant: "claude", reason: "score" });
  });
});
