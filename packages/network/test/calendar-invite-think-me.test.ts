import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest think me a", () => {
  test("think me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("think me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("think me the calendar invite for my meeting")).toEqual({});
  });

  test("think me something else is not an invite ask", () => {
    expect(calendarInviteRequest("think me a text")).toBeUndefined();
    expect(calendarInviteRequest("think me a calendar event")).toBeUndefined();
  });
});
