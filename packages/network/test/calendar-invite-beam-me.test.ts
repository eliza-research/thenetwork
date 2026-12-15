import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest beam me a", () => {
  test("beam me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("beam me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("beam me the calendar invite for my meeting")).toEqual({});
  });

  test("beam me something else is not an invite ask", () => {
    expect(calendarInviteRequest("beam me a text")).toBeUndefined();
    expect(calendarInviteRequest("beam me a calendar event")).toBeUndefined();
  });
});
