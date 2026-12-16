import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest arrange me a", () => {
  test("arrange me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("arrange me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("arrange me the calendar invite for my meeting")).toEqual({});
  });

  test("arrange me something else is not an invite ask", () => {
    expect(calendarInviteRequest("arrange me a text")).toBeUndefined();
    expect(calendarInviteRequest("arrange me a calendar event")).toBeUndefined();
  });
});
