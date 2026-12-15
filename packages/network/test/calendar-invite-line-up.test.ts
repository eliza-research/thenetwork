import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest line up a", () => {
  test("line up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("line up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("line up the calendar invite for my meeting")).toEqual({});
  });

  test("line up something else is not an invite ask", () => {
    expect(calendarInviteRequest("line up a text")).toBeUndefined();
    expect(calendarInviteRequest("line up a calendar event")).toBeUndefined();
  });
});
