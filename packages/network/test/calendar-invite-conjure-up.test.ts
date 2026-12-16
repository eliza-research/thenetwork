import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest conjure up a", () => {
  test("conjure up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conjure up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conjure up the calendar invite for my meeting")).toEqual({});
  });

  test("conjure up something else is not an invite ask", () => {
    expect(calendarInviteRequest("conjure up a text")).toBeUndefined();
    expect(calendarInviteRequest("conjure up a calendar event")).toBeUndefined();
  });
});
