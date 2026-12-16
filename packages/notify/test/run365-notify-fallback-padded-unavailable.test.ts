import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-padded-unavailable", () => {
  test("notify-fallback-padded-unavailable", () => {
    expect(selectFallbackChannel("sms", { unavailable: [" sms " as never] })).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["rcs"] })).toBe("sms");
    expect(selectFallbackChannel("SMS" as never, { unavailable: ["sms"] })).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: [" RCS " as never] })).toBe("rcs");
  });
});
