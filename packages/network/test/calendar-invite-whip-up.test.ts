import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest whip up a", () => {
  test("whip up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whip up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whip up the calendar invite for my meeting")).toEqual({});
  });

  test("whip up something else is not an invite ask", () => {
    expect(calendarInviteRequest("whip up a text")).toBeUndefined();
    expect(calendarInviteRequest("whip up a calendar event")).toBeUndefined();
  });
});
