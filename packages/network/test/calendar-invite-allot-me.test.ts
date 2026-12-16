import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest allot me a", () => {
  test("allot me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("allot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("allot me the calendar invite for my meeting")).toEqual({});
  });

  test("allot me something else is not an invite ask", () => {
    expect(calendarInviteRequest("allot me a text")).toBeUndefined();
    expect(calendarInviteRequest("allot me a calendar event")).toBeUndefined();
  });
});
