import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-selectfallback-unknown-preferred", () => {
  test("notify-selectfallback-unknown-preferred", () => {
    expect(selectFallbackChannel("bogus" as never)).toBe("imessage");
    expect(selectFallbackChannel("sms")).toBe("sms"); expect(selectFallbackChannel("sms", { unavailable: ["sms"] })).toBe("imessage");
  });
});
