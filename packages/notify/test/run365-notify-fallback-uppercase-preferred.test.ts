import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/wiring.ts";

describe("notify-fallback-uppercase-preferred", () => {
  test("notify-fallback-uppercase-preferred", () => {
    expect(selectFallbackChannel("SMS" as never)).toBe("sms");
    expect(selectFallbackChannel("sms")).toBe("sms");
  });
});
