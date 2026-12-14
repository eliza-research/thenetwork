import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-explicit-nan-streak", () => {
  test("notify-explicit-nan-streak", () => {
    const sig = { surface: "claude", active: true, acted: 0, ignored: 0, ignoredStreak: Number.NaN } as never;
    expect(resolveDelivery({ channel: "imessage", explicit: "claude" }, [sig], 0).mode).toBe("thread");
  });
});
