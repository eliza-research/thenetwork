import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/adapters/blooio-adapter.ts";

describe("bloo-fallback-string-unavailable", () => {
  test("bloo-fallback-string-unavailable", () => {
    expect(selectFallbackChannel("sms", { unavailable: "sms" as never })).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"] })).toBe("imessage");
    expect(selectFallbackChannel("sms")).toBe("sms");
  });
});
