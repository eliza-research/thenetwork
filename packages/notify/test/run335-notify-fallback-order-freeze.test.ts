import { describe, expect, test } from "vitest";
import { DEFAULT_CHANNEL_FALLBACK_ORDER, selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-order-freeze", () => {
  test("notify-fallback-order-freeze", () => {
    expect(Object.isFrozen(DEFAULT_CHANNEL_FALLBACK_ORDER)).toBe(true);
    expect(selectFallbackChannel("sms", { unavailable: ["sms"] })).toBe("imessage");
  });
});
