import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest station me a", () => {
  test("station me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("station me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("station me the calendar invite for my meeting")).toEqual({});
  });

  test("station me something else is not an invite ask", () => {
    expect(calendarInviteRequest("station me a text")).toBeUndefined();
    expect(calendarInviteRequest("station me a calendar event")).toBeUndefined();
  });
});
