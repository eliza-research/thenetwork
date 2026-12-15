import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest route me a", () => {
  test("route me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("route me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("route me the calendar invite for my meeting")).toEqual({});
  });

  test("route me something else is not an invite ask", () => {
    expect(calendarInviteRequest("route me a text")).toBeUndefined();
    expect(calendarInviteRequest("route me a calendar event")).toBeUndefined();
  });
});
