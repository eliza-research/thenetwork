import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest book a", () => {
  test("book a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("book a calendar invite")).toEqual({});
    expect(calendarInviteRequest("book the calendar invite for my meeting")).toEqual({});
  });

  test("book something else is not an invite ask", () => {
    expect(calendarInviteRequest("book a call")).toBeUndefined();
    expect(calendarInviteRequest("book a calendar event")).toBeUndefined();
  });
});
