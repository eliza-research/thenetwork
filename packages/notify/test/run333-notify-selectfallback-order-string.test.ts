import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-selectfallback-order-string", () => {
  test("notify-selectfallback-order-string", () => {
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: "sms" as never })).toBe("sms");
    expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: ["rcs"] })).toBe("rcs"); expect(selectFallbackChannel("imessage")).toBe("imessage");
  });
});
