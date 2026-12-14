import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-selectfallback-invalid-channel", () => {
  test("notify-selectfallback-invalid-channel", () => {
    expect(selectFallbackChannel("toString" as never)).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: ["bogus" as never, "telegram"] })).toBe("telegram");
  });
});
