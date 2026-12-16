import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest leave me a", () => {
  test("leave me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("leave me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("leave me the calendar invite for my meeting")).toEqual({});
  });

  test("leave me something else is not an invite ask", () => {
    expect(calendarInviteRequest("leave me a text")).toBeUndefined();
    expect(calendarInviteRequest("leave me a calendar event")).toBeUndefined();
  });
});
