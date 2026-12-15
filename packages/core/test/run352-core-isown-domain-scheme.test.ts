import { describe, expect, test } from "vitest";
import { isOwnCalendarIcsUrl } from "../src/ics.ts";

describe("core-isown-domain-scheme", () => {
  test("core-isown-domain-scheme", () => {
    { expect(isOwnCalendarIcsUrl("https://example.com/cal/abc.def.ics", "https://example.com/")).toBe(true); expect(isOwnCalendarIcsUrl("https://example.com/cal/abc.def.ics", "example.com:443")).toBe(true); }
    { expect(isOwnCalendarIcsUrl("https://example.com/cal/abc.def.ics", "example.com")).toBe(true); expect(isOwnCalendarIcsUrl("https://evil.example.net/cal/abc.def.ics", "https://example.com/")).toBe(false); }
  });
});
