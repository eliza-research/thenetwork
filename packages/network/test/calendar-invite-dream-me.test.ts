import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dream me a", () => {
  test("dream me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dream me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dream me the calendar invite for my meeting")).toEqual({});
  });

  test("dream me something else is not an invite ask", () => {
    expect(calendarInviteRequest("dream me a text")).toBeUndefined();
    expect(calendarInviteRequest("dream me a calendar event")).toBeUndefined();
  });
});
