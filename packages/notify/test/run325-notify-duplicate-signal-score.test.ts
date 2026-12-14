import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-duplicate-signal-score", () => {
  test("notify-duplicate-signal-score", () => {
    const sig = (surface: string, active: boolean, acted: number) => ({ surface, active, acted, ignored: 0, ignoredStreak: 0, lastUsedAt: 1000 }) as never;
    const delivery = resolveDelivery({ channel: "sms" } as never, [sig("claude", true, 9), sig("claude", false, 0), sig("chatgpt", true, 1)], 1000);
    expect(delivery.mode).toBe("button_page");
    if (delivery.mode === "button_page") expect(delivery.assistants).toEqual(["claude", "chatgpt"]);
  });
});
