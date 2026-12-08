import { describe, expect, it } from "vitest";
import { CALENDAR_DEFAULT_DURATION_MS, buildMeetupIcs, isOwnCalendarIcsUrl, MeetupIcsLeakError } from "../src/ics.ts";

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

  it("falls back to default duration when endMs truncates to the same UTC second as startMs", () => {
    const startMs = 1_700_000_000_000;
    const expectedStart = new Date(startMs).toISOString().replace(/[-:]|\.\d{3}/g, "");
    const expectedDefaultEnd = new Date(startMs + CALENDAR_DEFAULT_DURATION_MS).toISOString().replace(/[-:]|\.\d{3}/g, "");

    for (const [s, e] of [
      [startMs, startMs + 999],
      [startMs + 0.2, startMs + 0.8],
    ]) {
      const ics = buildMeetupIcs({
        uid: "meetup-1",
        dtstampMs: startMs,
        startMs: s,
        endMs: e,
        summary: "Coffee",
        location: "Cafe",
      });
      expect(ics).toContain(`DTSTART:${expectedStart}`);
      expect(ics).toContain(`DTEND:${expectedDefaultEnd}`);
    }

    const crossSecond = buildMeetupIcs({
      uid: "meetup-1",
      dtstampMs: startMs,
      startMs: startMs + 999,
      endMs: startMs + 1000,
      summary: "Coffee",
      location: "Cafe",
    });
    const expectedCrossEnd = new Date(startMs + 1000).toISOString().replace(/[-:]|\.\d{3}/g, "");
    expect(crossSecond).toContain(`DTSTART:${expectedStart}`);
    expect(crossSecond).toContain(`DTEND:${expectedCrossEnd}`);
  });

  it("leak-checks the location while keeping an allowlisted venue address", () => {
    const startMs = 1_700_000_000_000;
    expect(() => buildMeetupIcs({
      uid: "meetup-1",
      dtstampMs: startMs,
      startMs,
      summary: "Coffee",
      location: "Cafe mem_secret12345",
    })).toThrow(MeetupIcsLeakError);
    const ics = buildMeetupIcs({
      uid: "meetup-1",
      dtstampMs: startMs,
      startMs,
      summary: "Coffee",
      location: "123 Bedford Ave",
      leakOptions: { allow: ["123 Bedford Ave"] },
    });
    expect(ics).toContain("LOCATION:123 Bedford Ave");
  });

  it('keeps a confirmed video link and still checks private data (spec/calendarInvite.md, "Story: Add my booked meeting to my calendar")', () => {
    const startMs = 1_700_000_000_000;
    const videoUrl = "https://meet.ntwrk.party/room/vmt_2";
    const invite = { uid: "meetup-1", dtstampMs: startMs, startMs, summary: "Video intro", location: videoUrl };
    const leakOptions = { contactAllow: [videoUrl] };
    expect(buildMeetupIcs({ ...invite, leakOptions })).toContain(`LOCATION:${videoUrl}`);
    expect(() => buildMeetupIcs({ ...invite, location: `${videoUrl}0`, leakOptions })).toThrow(MeetupIcsLeakError);
    expect(() => buildMeetupIcs({ ...invite, leakOptions: { ...leakOptions, exact: [videoUrl] } })).toThrow(MeetupIcsLeakError);
  });

  it("rejects userinfo credentials, non-default ports and empty domains in isOwnCalendarIcsUrl", () => {
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "slop.date")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://app.slop.date/cal/abc.def.ics", "slop.date")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://attacker@slop.date/cal/abc.def.ics", "slop.date")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://attacker:pw@slop.date/cal/abc.def.ics", "slop.date")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date:8443/cal/abc.def.ics", "slop.date")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date:443/cal/abc.def.ics", "slop.date")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "   ")).toBe(false);
  });
});
