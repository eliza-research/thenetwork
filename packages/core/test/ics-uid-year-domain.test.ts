import { describe, expect, test } from "vitest";
import { buildMeetupIcs, isOwnCalendarIcsUrl } from "../src/ics.ts";
describe("ics uid, year and domain", () => {
  test("symbol-only uid falls back, year 10000 refuses, configured URL domain matches", () => {
    const startMs = Date.UTC(2026, 10, 1, 14);
    const ics = buildMeetupIcs({ uid: "....", dtstampMs: startMs, startMs, summary: "Coffee", location: "Cafe" });
    expect(ics).toContain("UID:meetup@thenetwork.invalid");
    expect(() => buildMeetupIcs({ uid: "meetup-1", dtstampMs: startMs, startMs: Date.UTC(10000, 0, 1), summary: "Coffee", location: "Cafe" })).toThrow(RangeError);
    expect(isOwnCalendarIcsUrl("https://example.com/cal/abc.def.ics", "https://example.com")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://cal.example.com/cal/abc.def.ics", "example.com:443/cal")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://example.com.evil.com/cal/abc.def.ics", "https://example.com")).toBe(false);
  });
});
