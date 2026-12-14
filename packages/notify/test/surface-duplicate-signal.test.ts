import { describe, expect, test } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

const signal = (surface: SurfaceSignal["surface"]): SurfaceSignal => ({
  surface, active: true, acted: 5, ignored: 0, ignoredStreak: 0, lastUsedAt: 1_000,
});

describe("resolveDelivery duplicate signals", () => {
  test("the same assistant signal twice lists the assistant once", () => {
    const delivery = resolveDelivery(
      { channel: "sms", explicit: "claude" },
      [signal("claude"), signal("chatgpt"), signal("chatgpt")],
      2_000,
    );
    expect(delivery.mode).toBe("button_page");
    expect(delivery.mode === "button_page" ? delivery.assistants : []).toEqual(["claude", "chatgpt"]);
  });
  test("distinct signals still resolve", () => {
    const delivery = resolveDelivery(
      { channel: "sms", explicit: "claude" },
      [signal("claude"), signal("chatgpt")],
      2_000,
    );
    expect(delivery.mode === "button_page" ? delivery.assistants : []).toEqual(["claude", "chatgpt"]);
  });
});
