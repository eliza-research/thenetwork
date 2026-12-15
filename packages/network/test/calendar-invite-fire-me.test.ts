import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest fire me a", () => {
  test("fire me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fire me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fire me the calendar invite for my meeting")).toEqual({});
  });

  test("fire me something else is not an invite ask", () => {
    expect(calendarInviteRequest("fire me a text")).toBeUndefined();
    expect(calendarInviteRequest("fire me a calendar event")).toBeUndefined();
  });
});
