import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lounge me a", () => {
  test("lounge me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lounge me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lounge me the calendar invite for my meeting")).toEqual({});
  });

  test("lounge me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lounge me a text")).toBeUndefined();
    expect(calendarInviteRequest("lounge me a calendar event")).toBeUndefined();
  });
});
