import { describe, expect, it } from "vitest";
import { CALENDAR_DEFAULT_DURATION_MS, buildMeetupIcs, checkMeetupIcsLeaks, isOwnCalendarIcsUrl, MeetupIcsLeakError } from "../src/ics.ts";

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

  it("uses the default duration when the end renders in the start second", () => {
    const startMs = 1_700_000_000_000;
    const base = { uid: "meetup-1", dtstampMs: startMs, startMs, summary: "Coffee", location: "Cafe" };
    const sameSecond = buildMeetupIcs({ ...base, endMs: startMs + 500 });
    const expectedDefault = new Date(startMs + CALENDAR_DEFAULT_DURATION_MS).toISOString().replace(/[-:]|\.\d{3}/g, "");
    expect(sameSecond).toContain(`DTEND:${expectedDefault}`);
    const laterSecond = buildMeetupIcs({ ...base, endMs: startMs + 1500 });
    const expectedLater = new Date(startMs + 1500).toISOString().replace(/[-:]|\.\d{3}/g, "");
    expect(laterSecond).toContain(`DTEND:${expectedLater}`);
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

  it("blocks the newer internal record id prefixes the output gate already withholds", () => {
    for (const id of ["inb_item1234", "pfr_factreq1", "pfc_factcand2", "tag_topic123", "lst_bike1234", "iso_sublet5678", "xrec_luma9012", "gig_task1234", "ex_swap1234"]) {
      expect(checkMeetupIcsLeaks({ summary: `Coffee ${id}`, location: "Cafe" }), id).toContain("internal:id");
    }
    expect(checkMeetupIcsLeaks({ summary: "Coffee and a gig", location: "Cafe" })).not.toContain("internal:id");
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
