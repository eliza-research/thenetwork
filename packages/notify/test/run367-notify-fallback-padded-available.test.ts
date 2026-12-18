import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-padded-available", () => {
  test("notify-fallback-padded-available", () => {
    expect(selectFallbackChannel("sms", { available: [" sms " as never] })).toBe("sms");
    expect(selectFallbackChannel("sms", { available: ["rcs"] })).toBe("rcs");
    expect(selectFallbackChannel("sms", { available: ["SMS" as never] })).toBe("sms");
  });
});
