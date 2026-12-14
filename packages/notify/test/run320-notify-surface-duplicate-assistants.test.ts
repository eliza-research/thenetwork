import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-surface-duplicate-assistants", () => {
  test("notify-surface-duplicate-assistants", async () => {
    const sig = (surface: string, acted: number) => ({ surface, active: true, acted, ignored: 0, ignoredStreak: 0, lastUsedAt: 1000 }) as never;
    const delivery = resolveDelivery({ channel: "sms" } as never, [sig("claude", 9), sig("claude", 9), sig("chatgpt", 1)], 1000);
    expect(delivery.mode).toBe("button_page");
    if (delivery.mode === "button_page") expect(delivery.assistants).toEqual(["claude", "chatgpt"]);
  });
});
