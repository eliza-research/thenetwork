import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest transmit me a", () => {
  test("transmit me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("transmit me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("transmit me the calendar invite for my meeting")).toEqual({});
  });

  test("transmit me something else is not an invite ask", () => {
    expect(calendarInviteRequest("transmit me a text")).toBeUndefined();
    expect(calendarInviteRequest("transmit me a calendar event")).toBeUndefined();
  });
});
