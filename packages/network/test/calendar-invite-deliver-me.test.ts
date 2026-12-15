import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest deliver me a", () => {
  test("deliver me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("deliver me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("deliver me the calendar invite for my meeting")).toEqual({});
  });

  test("deliver me something else is not an invite ask", () => {
    expect(calendarInviteRequest("deliver me a text")).toBeUndefined();
    expect(calendarInviteRequest("deliver me a calendar event")).toBeUndefined();
  });
});
