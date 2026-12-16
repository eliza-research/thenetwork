import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest think up a", () => {
  test("think up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("think up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("think up the calendar invite for my meeting")).toEqual({});
  });

  test("think up something else is not an invite ask", () => {
    expect(calendarInviteRequest("think up a text")).toBeUndefined();
    expect(calendarInviteRequest("think up a calendar event")).toBeUndefined();
  });
});
