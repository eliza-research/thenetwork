import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest draft me a", () => {
  test("draft me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("draft me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("draft me the calendar invite for my meeting")).toEqual({});
  });

  test("draft me something else is not an invite ask", () => {
    expect(calendarInviteRequest("draft me a text")).toBeUndefined();
    expect(calendarInviteRequest("draft me a calendar event")).toBeUndefined();
  });
});
