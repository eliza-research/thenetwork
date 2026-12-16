import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest prime me a", () => {
  test("prime me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prime me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prime me the calendar invite for my meeting")).toEqual({});
  });

  test("prime me something else is not an invite ask", () => {
    expect(calendarInviteRequest("prime me a text")).toBeUndefined();
    expect(calendarInviteRequest("prime me a calendar event")).toBeUndefined();
  });
});
