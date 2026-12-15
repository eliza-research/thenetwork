import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/adapters/blooio-adapter.ts";

describe("bloo-fallback-order-string", () => {
  test("bloo-fallback-order-string", () => {
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: "sms" as never })).toBe("sms");
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: ["rcs", "sms"] })).toBe("rcs");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: [] })).toBeNull();
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: "carrier-pigeon" as never })).toBeNull();
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: "" as never })).toBeNull();
  });
});
