import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/adapters/blooio-adapter.ts";

describe("bloo-fallback-string-unavailable", () => {
  test("bloo-fallback-string-unavailable", () => {
    expect(selectFallbackChannel("sms", { unavailable: "sms" as never })).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"] })).toBe("imessage");
    expect(selectFallbackChannel("sms")).toBe("sms");
  });
  test("run349 follow-up", () => {
    expect(selectFallbackChannel("sms", { available: "imessage" as never })).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: "imessage" as never })).toBe("imessage");
  });
});
