import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest cook me a", () => {
  test("cook me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cook me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cook me the calendar invite for my meeting")).toEqual({});
  });

  test("cook me something else is not an invite ask", () => {
    expect(calendarInviteRequest("cook me a text")).toBeUndefined();
    expect(calendarInviteRequest("cook me a calendar event")).toBeUndefined();
  });
});
