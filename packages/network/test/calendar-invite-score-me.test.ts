import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest score me a", () => {
  test("score me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("score me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("score me the calendar invite for my meeting")).toEqual({});
  });

  test("score me something else is not an invite ask", () => {
    expect(calendarInviteRequest("score me a text")).toBeUndefined();
    expect(calendarInviteRequest("score me a calendar event")).toBeUndefined();
  });
});
