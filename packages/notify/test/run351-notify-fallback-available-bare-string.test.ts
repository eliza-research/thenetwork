import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-available-bare-string", () => {
  test("notify-fallback-available-bare-string", () => {
    { expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], available: "sms" as never })).toBe("sms"); }
    { expect(selectFallbackChannel("imessage", { available: ["imessage"] })).toBe("imessage"); }
    { expect(selectFallbackChannel("sms", { unavailable: "sms" as never })).toBe("imessage"); }
    { expect(selectFallbackChannel("imessage", { unavailable: ["imessage"], fallbackOrder: "sms" as never })).toBe("sms"); }
  });
});
