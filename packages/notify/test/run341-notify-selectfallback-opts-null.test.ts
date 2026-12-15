import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-selectfallback-opts-null", () => {
  test("notify-selectfallback-opts-null", () => {
    expect(selectFallbackChannel("sms", null as never)).toBe("sms");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"] })).toBe("imessage");
  });
});
