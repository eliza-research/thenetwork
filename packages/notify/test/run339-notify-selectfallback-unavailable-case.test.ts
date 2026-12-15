import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-selectfallback-unavailable-case", () => {
  test("notify-selectfallback-unavailable-case", () => {
    expect(selectFallbackChannel("imessage", { unavailable: [" iMessage "] as never })).toBe("sms"); expect(selectFallbackChannel("imessage", { available: [" SMS "] as never })).toBe("sms");
    expect(selectFallbackChannel("imessage", { unavailable: ["sms"] })).toBe("imessage");
    expect(selectFallbackChannel("SMS" as never, { unavailable: ["sms"] })).toBe("imessage"); expect(selectFallbackChannel(" SMS " as never, {})).toBe("sms");
  });
});
