import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-uppercase-available", () => {
  test("notify-fallback-uppercase-available", () => {
    expect(selectFallbackChannel("sms", { available: ["SMS" as never] })).toBe("sms");
    expect(selectFallbackChannel("sms", { available: ["rcs"] })).toBe("rcs");
  });
});
