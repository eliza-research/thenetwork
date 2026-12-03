import { describe, expect, it } from "vitest";
import { CALENDAR_DEFAULT_DURATION_MS, buildMeetupIcs, isOwnCalendarIcsUrl } from "../src/ics.ts";

describe("ics bounds and calendar URL hardening", () => {
  it("falls back to default duration when endMs is non-finite instead of throwing", () => {
    const startMs = 1_700_000_000_000;
    const ics = buildMeetupIcs({
      uid: "meetup-1",
      dtstampMs: startMs,
      startMs,
      endMs: Number.POSITIVE_INFINITY,
      summary: "Coffee",
      location: "Cafe",
    });
    const expectedEnd = new Date(startMs + CALENDAR_DEFAULT_DURATION_MS).toISOString().replace(/[-:]|\.\d{3}/g, "");
    expect(ics).toContain(`DTEND:${expectedEnd}`);
  });

  it("rejects userinfo credentials and empty domains in isOwnCalendarIcsUrl", () => {
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "slop.date")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://app.slop.date/cal/abc.def.ics", "slop.date")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://attacker@slop.date/cal/abc.def.ics", "slop.date")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://attacker:pw@slop.date/cal/abc.def.ics", "slop.date")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "   ")).toBe(false);
  });
});
