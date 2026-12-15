import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest arrange a", () => {
  test("arrange a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("arrange a calendar invite")).toEqual({});
    expect(calendarInviteRequest("arrange the calendar invite for my meeting")).toEqual({});
  });

  test("arrange something else is not an invite ask", () => {
    expect(calendarInviteRequest("arrange a call")).toBeUndefined();
    expect(calendarInviteRequest("arrange a calendar event")).toBeUndefined();
  });
});
