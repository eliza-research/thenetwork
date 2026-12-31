import { describe, expect, test } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";
import type { Surface } from "../src/types.ts";

const sig = (surface: Surface): SurfaceSignal => ({
  surface, active: true, acted: 0, ignored: 0, ignoredStreak: 0,
});

describe("resolveDelivery", () => {
  test("a duplicated surface signal does not list an assistant twice", () => {
    const delivery = resolveDelivery(
      { channel: "sms", explicit: "claude" },
      [sig("claude"), sig("claude"), sig("chatgpt")],
      Date.UTC(2026, 11, 19, 12),
    );
    expect(delivery).toEqual({
      mode: "button_page", assistants: ["claude", "chatgpt"], reason: "explicit",
    });
  });
});
