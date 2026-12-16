import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest conduct me a", () => {
  test("conduct me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conduct me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conduct me the calendar invite for my meeting")).toEqual({});
  });

  test("conduct me something else is not an invite ask", () => {
    expect(calendarInviteRequest("conduct me a text")).toBeUndefined();
    expect(calendarInviteRequest("conduct me a calendar event")).toBeUndefined();
  });
});
