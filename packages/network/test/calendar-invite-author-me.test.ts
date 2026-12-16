import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest author me a", () => {
  test("author me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("author me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("author me the calendar invite for my meeting")).toEqual({});
  });

  test("author me something else is not an invite ask", () => {
    expect(calendarInviteRequest("author me a text")).toBeUndefined();
    expect(calendarInviteRequest("author me a calendar event")).toBeUndefined();
  });
});
