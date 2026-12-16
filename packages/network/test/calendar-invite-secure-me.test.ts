import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest secure me a", () => {
  test("secure me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("secure me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("secure me the calendar invite for my meeting")).toEqual({});
  });

  test("secure me something else is not an invite ask", () => {
    expect(calendarInviteRequest("secure me a text")).toBeUndefined();
    expect(calendarInviteRequest("secure me a calendar event")).toBeUndefined();
  });
});
