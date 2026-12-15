import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-selectfallback-array-opts", () => {
  test("notify-selectfallback-array-opts", () => {
    { expect(() => selectFallbackChannel("imessage", ["sms"] as never)).toThrow(/options must be an object/); }
    { expect(selectFallbackChannel("imessage", {})).toBe("imessage"); expect(selectFallbackChannel("imessage", { unavailable: ["imessage"] })).toBe("sms"); }
    { expect(() => selectFallbackChannel("imessage", "unavailable=sms" as never)).toThrow(/options must be an object/); }
    { expect(() => selectFallbackChannel("imessage", null as never)).toThrow(/options must be an object/); }
  });
});
