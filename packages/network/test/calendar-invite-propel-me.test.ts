import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest propel me a", () => {
  test("propel me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("propel me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("propel me the calendar invite for my meeting")).toEqual({});
  });

  test("propel me something else is not an invite ask", () => {
    expect(calendarInviteRequest("propel me a text")).toBeUndefined();
    expect(calendarInviteRequest("propel me a calendar event")).toBeUndefined();
  });
});
