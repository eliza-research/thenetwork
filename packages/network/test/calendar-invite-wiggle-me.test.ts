import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest wiggle me a", () => {
  test("wiggle me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wiggle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wiggle me the calendar invite for my meeting")).toEqual({});
  });

  test("wiggle me something else is not an invite ask", () => {
    expect(calendarInviteRequest("wiggle me a text")).toBeUndefined();
    expect(calendarInviteRequest("wiggle me a calendar event")).toBeUndefined();
  });
});
