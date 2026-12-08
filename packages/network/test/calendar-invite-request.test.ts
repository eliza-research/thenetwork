import { describe, expect, test } from "vitest";
import { calendarInviteRequest, requestedCalendarFile } from "../service/calendar-invite.ts";
import { APPS } from "../../platform/src/apps.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import type { Accounts } from "../../platform/src/accounts.ts";

// spec/calendarInvite.md, "The member asks for one current booking"
describe("calendar invite request", () => {
  test("a request with a polite wrapper still asks for the invite", () => {
    for (const text of [
      "calendar invite",
      "send me a calendar invite",
      "send me the calendar invite",
      "please send me the calendar invite",
      "send me a calendar invite please",
      "calendar invite please",
    ]) {
      expect(calendarInviteRequest(text), text).toEqual({});
    }
    expect(calendarInviteRequest("send me the calendar invite on 2026-12-10 at 18:30 please"))
      .toEqual({ localStart: "2026-12-10 18:30" });
  });

  test("a first-person want for the invite asks for one", () => {
    for (const text of [
      "I want a calendar invite",
      "I need a calendar invite",
      "I want the calendar invite",
      "I'd like a calendar invite",
      "I would like a calendar invite",
      "I want a calendar invite for my meeting",
      "calendar invite, please",
      "send me a calendar invite, please",
      "send me a calendar invite, thanks",
    ]) {
      expect(calendarInviteRequest(text), text).toEqual({});
    }
    expect(calendarInviteRequest("I want a calendar invite on 2026-12-10 at 18:30"))
      .toEqual({ localStart: "2026-12-10 18:30" });
    expect(calendarInviteRequest("I want a calendar invite on 2026-12-10 at 18:30 for my meeting"))
      .toEqual({ localStart: "2026-12-10 18:30" });
    expect(calendarInviteRequest("I want a calendar invite for our meeting"))
      .toEqual({});
  });

  test("a refusal, a quote or a question about invites does not ask for one", () => {
    for (const text of [
      "don't send me a calendar invite",
      "she said send me a calendar invite",
      "how do calendar invites work?",
      "send him a calendar invite",
      "can you send me a calendar invite?",
      "I don't want a calendar invite",
      "she wants a calendar invite",
      "I want a calendar invite for him",
      "if I want a calendar invite I'll ask",
    ]) {
      expect(calendarInviteRequest(text), text).toBeUndefined();
    }
  });
});

describe("requestedCalendarFile sub-second end_at bounds", () => {
  const token = "a".repeat(43);
  const start = Date.UTC(2026, 10, 21, 15, 0, 0); // 20261121T150000Z
  const now = start - 60 * 60_000;

  async function download(endAt: number | null, isVideo = false): Promise<string> {
    const booking = {
      id: "opp-1",
      meeting_at: new Date(start),
      venue: isVideo ? null : "Blue Bottle",
      venue_area: isVideo ? null : "SoHo",
      end_at: endAt,
      revision: 1,
      booking_told: true,
      city: "nyc",
      category: "friends",
      lane: null,
      teen_ruled: false,
      work_channel: isVideo ? "ScheduledVideo" : null,
      video_slot_at: isVideo ? start : null,
      video_url: isVideo ? "https://meet.example.com/room-1" : null,
    };
    const tx = ((strings: TemplateStringsArray) => {
      const q = strings.join("?");
      if (q.includes("from platform.calendar_invites")) {
        return Promise.resolve([{
          member_id: "mem-1",
          phone_hash: "hash-1",
          opportunity_id: "opp-1",
          network_id: "friends:nyc",
          meeting_at: new Date(start),
          schedule_revision: 1,
          issued_at: new Date(now),
          expires_at: new Date(start + 4 * 60 * 60_000),
        }]);
      }
      if (q.includes("from network.network_state")) return Promise.resolve([{ id: "friends:nyc" }]);
      if (q.includes("from network.members")) {
        return Promise.resolve([{ home_city: "nyc", home_area: null, prefs: {}, participation_state: "active" }]);
      }
      if (q.includes("from network.opportunities")) return Promise.resolve([booking]);
      return "";
    }) as unknown as SQL;
    const accounts = {
      byPhoneHash: async () => ({ e164: "+12125550100" }),
      activeMembership: async () => ({ person: { id: "per-1" }, membership: { memberId: "mem-1" } }),
      lowestAge: async () => 30,
    } as unknown as Accounts;

    const response = await requestedCalendarFile(tx, accounts, APPS.friends, token, () => now);
    expect(response.status).toBe(200);
    return response.text();
  }

  test("omits DTEND for non-video booking when end_at truncates to the same UTC second as start", async () => {
    const ics = await download(start + 999, false);
    const lines = ics.split("\r\n");
    expect(lines).toContain("DTSTART:20261121T150000Z");
    expect(lines.find(line => line.startsWith("DTEND:"))).toBeUndefined();
  });

  test("falls back to 30-minute default DTEND for video booking when end_at truncates to the same UTC second", async () => {
    const ics = await download(start + 999, true);
    const lines = ics.split("\r\n");
    expect(lines).toContain("DTSTART:20261121T150000Z");
    expect(lines).toContain("DTEND:20261121T153000Z");
  });

  test("preserves DTEND when end_at crosses into the next UTC second", async () => {
    const ics = await download(start + 1000, false);
    const lines = ics.split("\r\n");
    expect(lines).toContain("DTSTART:20261121T150000Z");
    expect(lines).toContain("DTEND:20261121T150001Z");
  });

  test("rejects end_at earlier than start even across a second boundary", async () => {
    const nonVideo = (await download(start - 1000, false)).split("\r\n");
    expect(nonVideo).toContain("DTSTART:20261121T150000Z");
    expect(nonVideo.find(line => line.startsWith("DTEND:"))).toBeUndefined();

    const video = (await download(start - 1000, true)).split("\r\n");
    expect(video).toContain("DTSTART:20261121T150000Z");
    expect(video).toContain("DTEND:20261121T153000Z");
  });
});
