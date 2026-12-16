import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest bump me a", () => {
  test("bump me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bump me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bump me the calendar invite for my meeting")).toEqual({});
  });

  test("bump me something else is not an invite ask", () => {
    expect(calendarInviteRequest("bump me a text")).toBeUndefined();
    expect(calendarInviteRequest("bump me a calendar event")).toBeUndefined();
  });
});
