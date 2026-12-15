import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest set up a", () => {
  test("set up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("set up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("set up the calendar invite for my meeting")).toEqual({});
  });

  test("set up something else is not an invite ask", () => {
    expect(calendarInviteRequest("set up a call")).toBeUndefined();
    expect(calendarInviteRequest("set up a calendar event")).toBeUndefined();
  });
});
