import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-padded-preferred", () => {
  test("notify-fallback-padded-preferred", () => {
    expect(selectFallbackChannel(" sms " as never)).toBe("sms");
    expect(selectFallbackChannel("sms")).toBe("sms");
  });
});
