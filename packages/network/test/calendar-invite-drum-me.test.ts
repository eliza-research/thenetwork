import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest drum me a", () => {
  test("drum me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drum me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drum me the calendar invite for my meeting")).toEqual({});
  });

  test("drum me something else is not an invite ask", () => {
    expect(calendarInviteRequest("drum me a text")).toBeUndefined();
    expect(calendarInviteRequest("drum me a calendar event")).toBeUndefined();
  });
});
