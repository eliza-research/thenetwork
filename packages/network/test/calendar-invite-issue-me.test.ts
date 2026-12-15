import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest issue me a", () => {
  test("issue me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("issue me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("issue me the calendar invite for my meeting")).toEqual({});
  });

  test("issue me something else is not an invite ask", () => {
    expect(calendarInviteRequest("issue me a text")).toBeUndefined();
    expect(calendarInviteRequest("issue me a calendar event")).toBeUndefined();
  });
});
