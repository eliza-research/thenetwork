import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest gear me a", () => {
  test("gear me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gear me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gear me the calendar invite for my meeting")).toEqual({});
  });

  test("gear me something else is not an invite ask", () => {
    expect(calendarInviteRequest("gear me a text")).toBeUndefined();
    expect(calendarInviteRequest("gear me a calendar event")).toBeUndefined();
  });
});
