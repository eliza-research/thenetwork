import { describe, expect, test } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

// spec/notificationDelivery.md: an automatic choice needs a lead of at least two
// over the runner-up "including the channel itself", and the score adds one for an
// active connection. SurfaceSignal.active is "always true for their channel", but
// the stored channel signal is created blank (active: false) and setActive is only
// called for assistants — so resolveDelivery must score the channel as active.
describe("resolveDelivery channel score", () => {
  const now = Date.UTC(2026, 11, 13, 12);
  // As stored after one acted-on thread delivery: acted 1, recent, active false.
  // True channel score: 1*3 + 2 (recent) + 1 (active) = 6.
  const channel: SurfaceSignal = {
    surface: "imessage", active: false, lastUsedAt: now, acted: 1, ignored: 0, ignoredStreak: 0,
  };
  const claude = (acted: number): SurfaceSignal => ({
    surface: "claude", active: true, acted, ignored: 0, ignoredStreak: 0,
  });

  test("assistant with only a one-point lead over the channel does not win", () => {
    // Claude: 2*3 + 1 (active) = 7; lead over the channel's 6 is 1 < 2.
    expect(resolveDelivery({ channel: "imessage" }, [channel, claude(2)], now))
      .toEqual({ mode: "thread", reason: "no_clear_leader" });
  });

  test("assistant with a clear lead still wins", () => {
    // Claude: 3*3 + 1 = 10; lead 4 >= 2.
    expect(resolveDelivery({ channel: "imessage" }, [channel, claude(3)], now))
      .toEqual({ mode: "deeplink", assistant: "claude", reason: "score" });
  });
});
