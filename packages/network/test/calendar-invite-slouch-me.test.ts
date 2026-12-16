import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest slouch me a", () => {
  test("slouch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("slouch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("slouch me the calendar invite for my meeting")).toEqual({});
  });

  test("slouch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("slouch me a text")).toBeUndefined();
    expect(calendarInviteRequest("slouch me a calendar event")).toBeUndefined();
  });
});
