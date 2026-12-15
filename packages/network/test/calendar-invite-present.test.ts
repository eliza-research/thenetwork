import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest present a", () => {
  test("present a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("present a calendar invite")).toEqual({});
    expect(calendarInviteRequest("present the calendar invite for my meeting")).toEqual({});
  });

  test("present something else is not an invite ask", () => {
    expect(calendarInviteRequest("present a text")).toBeUndefined();
    expect(calendarInviteRequest("present a calendar event")).toBeUndefined();
  });
});
