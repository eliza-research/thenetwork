import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest schedule a", () => {
  test("schedule a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("schedule a calendar invite")).toEqual({});
    expect(calendarInviteRequest("schedule the calendar invite for my meeting")).toEqual({});
  });

  test("schedule something else is not an invite ask", () => {
    expect(calendarInviteRequest("schedule a call")).toBeUndefined();
    expect(calendarInviteRequest("schedule a calendar event")).toBeUndefined();
  });
});
