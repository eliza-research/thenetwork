import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest jot me a", () => {
  test("jot me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jot me the calendar invite for my meeting")).toEqual({});
  });

  test("jot me something else is not an invite ask", () => {
    expect(calendarInviteRequest("jot me a text")).toBeUndefined();
    expect(calendarInviteRequest("jot me a calendar event")).toBeUndefined();
  });
});
