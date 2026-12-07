import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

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

  test("a definite meeting phrase still asks for the invite", () => {
    for (const text of [
      "send me a calendar invite for the meeting",
      "calendar invite for this meeting",
      "I want a calendar invite for the meeting please",
    ]) {
      expect(calendarInviteRequest(text), text).toEqual({});
    }
    expect(calendarInviteRequest("send me a calendar invite for the meeting on 2026-12-10 at 18:30"))
      .toEqual({ localStart: "2026-12-10 18:30" });
    expect(calendarInviteRequest("send me a calendar invite on 2026-12-10 at 18:30 for this meeting"))
      .toEqual({ localStart: "2026-12-10 18:30" });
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
      "send me a calendar invite for his meeting",
      "send me a calendar invite for a meeting",
    ]) {
      expect(calendarInviteRequest(text), text).toBeUndefined();
    }
  });
});
