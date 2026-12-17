import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest bow me a", () => {
  test("bow me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bow me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bow me the calendar invite for my meeting")).toEqual({});
  });

  test("bow me something else is not an invite ask", () => {
    expect(calendarInviteRequest("bow me a text")).toBeUndefined();
    expect(calendarInviteRequest("bow me a calendar event")).toBeUndefined();
  });
});
