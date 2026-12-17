import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest hurry me a", () => {
  test("hurry me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hurry me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hurry me the calendar invite for my meeting")).toEqual({});
  });

  test("hurry me something else is not an invite ask", () => {
    expect(calendarInviteRequest("hurry me a text")).toBeUndefined();
    expect(calendarInviteRequest("hurry me a calendar event")).toBeUndefined();
  });
});
