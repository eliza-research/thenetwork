import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-padded-order", () => {
  test("notify-fallback-padded-order", () => {
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: [" rcs " as never] })).toBe("rcs");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: ["rcs"] })).toBe("rcs");
  });
});
