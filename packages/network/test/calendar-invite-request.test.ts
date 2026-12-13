import { describe, expect, test } from "vitest";
import { calendarInviteRequest, requestedCalendarFile } from "../service/calendar-invite.ts";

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

// spec/calendarInvite.md, "Story: Add my booked meeting to my calendar"
describe("requested calendar file end", () => {
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const start = now + 24 * 3_600_000;
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const accounts = {
    byPhoneHash: async () => ({ e164: "+12125550123" }),
    activeMembership: async () => ({ person: { id: "per_1" }, membership: { memberId: "mem_1" } }),
    lowestAge: async () => 30,
    phoneHash: () => "hash1",
  };
  const app = { id: "friends", domain: "friends.help", minJoinAge: 13, minMatchAge: 18 };
  const fileFor = async (booking: Record<string, unknown>) => {
    const tx = async (strings: TemplateStringsArray) => {
      const query = strings.join("?");
      if (query.includes("platform.calendar_invites")) return [{
        member_id: "mem_1", phone_hash: "hash1", opportunity_id: "opp_1", network_id: "net:nyc",
        meeting_at: new Date(start), schedule_revision: 0, issued_at: new Date(now), expires_at: new Date(start),
      }];
      if (query.includes("for share")) return [{ id: "net:nyc" }];
      if (query.includes("network.members")) return [{ home_city: "nyc", home_area: null, prefs: {}, participation_state: "normal" }];
      return [booking];
    };
    const response = await requestedCalendarFile(
      tx as never, accounts as never, app as never, "A".repeat(43), () => now,
    );
    expect(response.status).toBe(200);
    return response.text();
  };
  const booking = {
    id: "opp_1", meeting_at: new Date(start), venue: "Bryant Park", venue_area: "Midtown",
    end_at: null, revision: 0, booking_told: true, city: "nyc", category: "social",
    lane: null, teen_ruled: false, work_channel: null, video_slot_at: null, video_url: null,
  };

  test("an in-person booking without a plan window still ends 90 minutes after it starts", async () => {
    expect(await fileFor(booking)).toContain(`DTEND:${stamp(start + 90 * 60_000)}`);
    expect(await fileFor({ ...booking, end_at: start - 3_600_000 })).toContain(`DTEND:${stamp(start + 90 * 60_000)}`);
  });

  test("a plan window end and the 30-minute video end are kept", async () => {
    expect(await fileFor({ ...booking, end_at: start + 2 * 3_600_000 })).toContain(`DTEND:${stamp(start + 2 * 3_600_000)}`);
    expect(await fileFor({
      ...booking, venue: null, work_channel: "ScheduledVideo", video_slot_at: start,
      video_url: "https://meet.example.com/room1",
    })).toContain(`DTEND:${stamp(start + 30 * 60_000)}`);
  });
});
