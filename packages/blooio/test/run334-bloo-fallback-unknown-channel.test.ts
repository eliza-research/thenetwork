import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/adapters/blooio-adapter.ts";

describe("bloo-fallback-unknown-channel", () => {
  test("bloo-fallback-unknown-channel", () => {
    expect(selectFallbackChannel("carrier-pigeon" as never)).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: ["carrier-pigeon", "rcs"] as never })).toBe("rcs");
    expect(selectFallbackChannel("sms")).toBe("sms"); expect(selectFallbackChannel("sms", { unavailable: ["imessage", "sms", "rcs", "whatsapp", "telegram", "mcp"] })).toBeNull();
  });
});
