import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendar invite can-you request", () => {
  test("the can/could/would-you form asks like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("can you send me a calendar invite?")).toEqual({});
    expect(calendarInviteRequest("could you please send me the calendar invite for my meeting?")).toEqual({});
    expect(calendarInviteRequest("would you send me a calendar invite on 2026-12-10 at 18:30?"))
      .toEqual({ localStart: "2026-12-10 18:30" });
  });

  test("asking for someone else is not the member's invite request", () => {
    expect(calendarInviteRequest("can you send him a calendar invite?")).toBeUndefined();
    expect(calendarInviteRequest("can you send me a calendar invite for someone else?")).toBeUndefined();
  });
});
