import { describe, expect, test } from "vitest";
import { DEFAULT_FALLBACK_CHANNELS, selectFallbackChannel } from "../src/adapters/blooio-adapter.ts";

describe("blooio-fallback-channels-frozen", () => {
  test("blooio-fallback-channels-frozen", () => {
    expect(Object.isFrozen(DEFAULT_FALLBACK_CHANNELS)).toBe(true);
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"] })).toBe("sms");
  });
});
