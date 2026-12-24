import { describe, expect, it } from "vitest";
import { buildMeetupIcs } from "../src/ics.ts";

describe("ics timestamp year range", () => {
  it("refuses a start in year 10000 instead of writing a malformed DTSTART", () => {
    const startMs = Date.UTC(10000, 0, 1);
    expect(() => buildMeetupIcs({
      uid: "meetup-1", dtstampMs: 1_700_000_000_000, startMs, summary: "Coffee", location: "Cafe",
    })).toThrow(RangeError);
  });

  it("refuses a dtstamp before year 0000", () => {
    const beforeYearZero = -62167219200000 - 1; // 1ms before 0000-01-01T00:00:00Z
    expect(() => buildMeetupIcs({
      uid: "meetup-1", dtstampMs: beforeYearZero, startMs: 1_700_000_000_000, summary: "Coffee", location: "Cafe",
    })).toThrow(RangeError);
  });

  it("still writes ordinary timestamps, including year 9999", () => {
    const ics = buildMeetupIcs({
      uid: "meetup-1", dtstampMs: Date.UTC(9999, 0, 1), startMs: Date.UTC(9999, 0, 1, 1),
      summary: "Coffee", location: "Cafe",
    });
    expect(ics).toContain("DTSTART:99990101T010000Z");
  });
});
