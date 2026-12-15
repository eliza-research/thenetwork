import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/adapters/blooio-adapter.ts";

describe("bloo-fallback-available-string", () => {
  test("bloo-fallback-available-string", () => {
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], available: "sms" as never })).toBe("sms");
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], available: ["rcs"] })).toBe("rcs");
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], available: [] })).toBeNull();
  });
  test("run351 follow-up", () => {
    expect(selectFallbackChannel("sms", { unavailable: "sms" as never })).toBe("imessage");
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: "sms" as never })).toBe("sms");
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: ["rcs"] })).toBe("rcs");
  });
});
