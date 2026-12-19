import { describe, expect, it } from "vitest";
import { isOwnCalendarIcsUrl } from "../src/ics.ts";

describe("isOwnCalendarIcsUrl trailing-dot host", () => {
  it("reads example.com. as example.com", () => {
    expect(isOwnCalendarIcsUrl("https://example.com./cal/abc.def.ics", "example.com")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://cal.example.com./cal/abc.def.ics", "example.com")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://example.com/cal/abc.def.ics", "example.com")).toBe(true);
  });
  it("still rejects a look-alike host", () => {
    expect(isOwnCalendarIcsUrl("https://example.com.evil.com/cal/abc.def.ics", "example.com")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://notexample.com/cal/abc.def.ics", "example.com")).toBe(false);
  });
});
