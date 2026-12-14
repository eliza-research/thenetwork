import { describe, expect, test } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

const signal = (surface: SurfaceSignal["surface"], overrides: Partial<SurfaceSignal> = {}): SurfaceSignal => ({
  surface, active: true, acted: 5, ignored: 0, ignoredStreak: 0, lastUsedAt: 1_000, ...overrides,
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
  test("a later unusable duplicate wins over an earlier usable one", () => {
    const delivery = resolveDelivery(
      { channel: "sms", explicit: "claude" },
      [signal("claude"), signal("chatgpt"), signal("chatgpt", { ignoredStreak: 2 })],
      2_000,
    );
    expect(delivery.mode === "button_page" ? delivery.assistants : []).toEqual(["claude"]);
  });
  test("a later usable duplicate wins over an earlier unusable one", () => {
    const delivery = resolveDelivery(
      { channel: "sms", explicit: "claude" },
      [signal("claude"), signal("chatgpt", { ignoredStreak: 2 }), signal("chatgpt")],
      2_000,
    );
    expect(delivery.mode === "button_page" ? delivery.assistants : []).toEqual(["claude", "chatgpt"]);
  });
});
