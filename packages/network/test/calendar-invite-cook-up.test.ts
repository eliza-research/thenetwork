import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest cook up a", () => {
  test("cook up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cook up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cook up the calendar invite for my meeting")).toEqual({});
  });

  test("cook up something else is not an invite ask", () => {
    expect(calendarInviteRequest("cook up a text")).toBeUndefined();
    expect(calendarInviteRequest("cook up a calendar event")).toBeUndefined();
  });
});
