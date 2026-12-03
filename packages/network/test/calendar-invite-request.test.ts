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

  test("a refusal, a quote or a question about invites does not ask for one", () => {
    for (const text of [
      "don't send me a calendar invite",
      "she said send me a calendar invite",
      "how do calendar invites work?",
      "send him a calendar invite",
      "can you send me a calendar invite?",
    ]) {
      expect(calendarInviteRequest(text), text).toBeUndefined();
    }
  });
});
