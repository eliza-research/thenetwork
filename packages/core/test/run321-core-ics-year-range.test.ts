import { describe, expect, test } from "vitest";
import { buildMeetupIcs } from "../src/ics.ts";

describe("core-ics-year-range", () => {
  test("core-ics-year-range", () => {
    expect(() => buildMeetupIcs({ uid: "meetup-1", dtstampMs: 0, startMs: Date.UTC(10000, 0, 1), summary: "Coffee", location: "Cafe" })).toThrow(RangeError);
    expect(buildMeetupIcs({ uid: "meetup-1", dtstampMs: 0, startMs: Date.UTC(2026, 0, 1, 12), summary: "Coffee", location: "Cafe" })).toContain("DTSTART:20260101T120000Z");
  });
});
