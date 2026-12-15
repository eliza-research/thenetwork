import { describe, expect, test } from "vitest";
import { DEFAULT_FALLBACK_CHANNELS, selectFallbackChannel } from "../src/adapters/blooio-adapter.ts";

describe("bloo-fallback-channels-frozen", () => {
  test("bloo-fallback-channels-frozen", () => {
    expect(Object.isFrozen(DEFAULT_FALLBACK_CHANNELS)).toBe(true);
    expect(DEFAULT_FALLBACK_CHANNELS[0]).toBe("imessage");
  });
});
