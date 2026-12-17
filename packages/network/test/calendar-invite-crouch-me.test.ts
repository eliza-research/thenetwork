import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest crouch me a", () => {
  test("crouch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("crouch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("crouch me the calendar invite for my meeting")).toEqual({});
  });

  test("crouch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("crouch me a text")).toBeUndefined();
    expect(calendarInviteRequest("crouch me a calendar event")).toBeUndefined();
  });
});
