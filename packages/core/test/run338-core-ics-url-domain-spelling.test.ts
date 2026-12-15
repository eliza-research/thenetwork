import { describe, expect, test } from "vitest";
import { isOwnCalendarIcsUrl } from "../src/ics.ts";

describe("core-ics-url-domain-spelling", () => {
  test("core-ics-url-domain-spelling", () => {
    expect(isOwnCalendarIcsUrl("https://example.com/cal/abc.def.ics", "https://example.com")).toBe(true); expect(isOwnCalendarIcsUrl("https://cal.example.com/cal/abc.def.ics", "example.com:443")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://example.com/cal/abc.def.ics", "example.com")).toBe(true); expect(isOwnCalendarIcsUrl("https://evil.example.net/cal/abc.def.ics", "example.com")).toBe(false);
  });
});
