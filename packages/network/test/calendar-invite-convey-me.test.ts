import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest convey me a", () => {
  test("convey me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("convey me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("convey me the calendar invite for my meeting")).toEqual({});
  });

  test("convey me something else is not an invite ask", () => {
    expect(calendarInviteRequest("convey me a text")).toBeUndefined();
    expect(calendarInviteRequest("convey me a calendar event")).toBeUndefined();
  });
});
