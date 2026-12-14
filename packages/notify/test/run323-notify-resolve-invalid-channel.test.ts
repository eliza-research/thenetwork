import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-resolve-invalid-channel", () => {
  test("notify-resolve-invalid-channel", () => {
    const sig = { surface: "claude", active: true, acted: 1, ignored: 0, ignoredStreak: 0, lastUsedAt: 1000 } as never;
    expect(resolveDelivery({ channel: "pager", explicit: "claude" } as never, [sig], 1000).mode).toBe("thread");
    expect(resolveDelivery({ channel: "sms", explicit: "claude" } as never, [sig], 1000).mode).toBe("button_page");
  });
});
