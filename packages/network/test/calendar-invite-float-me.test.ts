import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest float me a", () => {
  test("float me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("float me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("float me the calendar invite for my meeting")).toEqual({});
  });

  test("float me something else is not an invite ask", () => {
    expect(calendarInviteRequest("float me a text")).toBeUndefined();
    expect(calendarInviteRequest("float me a calendar event")).toBeUndefined();
  });
});
