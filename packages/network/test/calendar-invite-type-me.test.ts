import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest type me a", () => {
  test("type me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("type me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("type me the calendar invite for my meeting")).toEqual({});
  });

  test("type me something else is not an invite ask", () => {
    expect(calendarInviteRequest("type me a text")).toBeUndefined();
    expect(calendarInviteRequest("type me a calendar event")).toBeUndefined();
  });
});
