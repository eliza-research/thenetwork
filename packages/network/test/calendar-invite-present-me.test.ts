import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest present me a", () => {
  test("present me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("present me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("present me the calendar invite for my meeting")).toEqual({});
  });

  test("present me something else is not an invite ask", () => {
    expect(calendarInviteRequest("present me a text")).toBeUndefined();
    expect(calendarInviteRequest("present me a calendar event")).toBeUndefined();
  });
});
