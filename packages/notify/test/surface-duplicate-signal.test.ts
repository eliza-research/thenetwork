import { describe, expect, test } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

const claude = (over: Partial<SurfaceSignal> = {}): SurfaceSignal => ({
  surface: "claude", active: true, acted: 2, ignored: 0, ignoredStreak: 0, ...over,
});

describe("resolveDelivery duplicate signals", () => {
  test("the same assistant listed twice still leads by its own score", () => {
    const delivery = resolveDelivery({ channel: "sms" }, [claude(), claude()], 1_000);
    expect(delivery).toEqual({ mode: "button_page", assistants: ["claude"], reason: "score" });
  });

  test("a later row for the same surface is the one that counts", () => {
    const delivery = resolveDelivery({ channel: "sms" }, [claude(), claude({ active: false })], 1_000);
    expect(delivery.mode).toBe("thread");
  });
});
