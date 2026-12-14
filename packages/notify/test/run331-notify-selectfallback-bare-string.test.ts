import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-selectfallback-bare-string", () => {
  test("notify-selectfallback-bare-string", () => {
    expect(selectFallbackChannel("imessage", { unavailable: "imessage" as never })).toBe("sms"); expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], available: "sms" as never })).toBe("sms");
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"] })).toBe("sms"); expect(selectFallbackChannel("imessage")).toBe("imessage");
  });
});
