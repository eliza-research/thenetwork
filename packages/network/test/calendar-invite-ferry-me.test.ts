import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest ferry me a", () => {
  test("ferry me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ferry me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ferry me the calendar invite for my meeting")).toEqual({});
  });

  test("ferry me something else is not an invite ask", () => {
    expect(calendarInviteRequest("ferry me a text")).toBeUndefined();
    expect(calendarInviteRequest("ferry me a calendar event")).toBeUndefined();
  });
});
