import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest sort out a", () => {
  test("sort out a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sort out a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sort out the calendar invite for my meeting")).toEqual({});
  });

  test("sort out something else is not an invite ask", () => {
    expect(calendarInviteRequest("sort out a text")).toBeUndefined();
    expect(calendarInviteRequest("sort out a calendar event")).toBeUndefined();
  });
});
