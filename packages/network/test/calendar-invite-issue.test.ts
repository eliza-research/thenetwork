import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest issue a", () => {
  test("issue a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("issue a calendar invite")).toEqual({});
    expect(calendarInviteRequest("issue the calendar invite for my meeting")).toEqual({});
  });

  test("issue something else is not an invite ask", () => {
    expect(calendarInviteRequest("issue a refund")).toBeUndefined();
    expect(calendarInviteRequest("issue a calendar event")).toBeUndefined();
  });
});
