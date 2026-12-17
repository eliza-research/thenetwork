import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dash me a", () => {
  test("dash me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dash me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dash me the calendar invite for my meeting")).toEqual({});
  });

  test("dash me something else is not an invite ask", () => {
    expect(calendarInviteRequest("dash me a text")).toBeUndefined();
    expect(calendarInviteRequest("dash me a calendar event")).toBeUndefined();
  });
});
