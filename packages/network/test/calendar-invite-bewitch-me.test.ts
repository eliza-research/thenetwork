import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest bewitch me a", () => {
  test("bewitch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bewitch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bewitch me the calendar invite for my meeting")).toEqual({});
  });

  test("bewitch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("bewitch me a text")).toBeUndefined();
    expect(calendarInviteRequest("bewitch me a calendar event")).toBeUndefined();
  });
});
