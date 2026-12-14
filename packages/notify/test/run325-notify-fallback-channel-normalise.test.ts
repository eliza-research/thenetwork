import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-channel-normalise", () => {
  test("notify-fallback-channel-normalise", () => {
    expect(selectFallbackChannel(" Telegram " as never)).toBe("telegram");
    expect(selectFallbackChannel("sms", { unavailable: [" SMS "] as never })).toBe("imessage");
    expect(selectFallbackChannel("sms")).toBe("sms");
  });
});
