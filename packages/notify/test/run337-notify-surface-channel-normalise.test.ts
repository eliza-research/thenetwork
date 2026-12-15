import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-surface-channel-normalise", () => {
  test("notify-surface-channel-normalise", () => {
    const sig = [{ surface: "claude", active: true, lastUsedAt: 1000, acted: 1, ignored: 0, ignoredStreak: 0 }] as never; expect(resolveDelivery({ channel: " SMS ", explicit: "claude" } as never, sig, 2000).mode).toBe("button_page");
    expect(resolveDelivery({ channel: "imessage", explicit: "claude" }, sig, 2000).mode).toBe("deeplink");
  });
});
