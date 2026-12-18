import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-uppercase-order", () => {
  test("notify-fallback-uppercase-order", () => {
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: ["RCS" as never] })).toBe("rcs");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: ["rcs"] })).toBe("rcs");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: [" rcs " as never] })).toBe("rcs");
  });
});
