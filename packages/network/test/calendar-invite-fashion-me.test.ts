import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest fashion me a", () => {
  test("fashion me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fashion me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fashion me the calendar invite for my meeting")).toEqual({});
  });

  test("fashion me something else is not an invite ask", () => {
    expect(calendarInviteRequest("fashion me a text")).toBeUndefined();
    expect(calendarInviteRequest("fashion me a calendar event")).toBeUndefined();
  });
});
