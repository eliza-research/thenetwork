import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest notify me a", () => {
  test("notify me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("notify me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("notify me the calendar invite for my meeting")).toEqual({});
  });

  test("notify me something else is not an invite ask", () => {
    expect(calendarInviteRequest("notify me a text")).toBeUndefined();
    expect(calendarInviteRequest("notify me a calendar event")).toBeUndefined();
  });
});
