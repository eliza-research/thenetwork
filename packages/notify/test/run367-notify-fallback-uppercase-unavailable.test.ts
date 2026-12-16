import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-uppercase-unavailable", () => {
  test("notify-fallback-uppercase-unavailable", () => {
    expect(selectFallbackChannel("sms", { unavailable: ["SMS" as never] })).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["rcs"] })).toBe("sms");
  });
});
