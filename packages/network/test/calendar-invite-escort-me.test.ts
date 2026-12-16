import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest escort me a", () => {
  test("escort me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("escort me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("escort me the calendar invite for my meeting")).toEqual({});
  });

  test("escort me something else is not an invite ask", () => {
    expect(calendarInviteRequest("escort me a text")).toBeUndefined();
    expect(calendarInviteRequest("escort me a calendar event")).toBeUndefined();
  });
});
