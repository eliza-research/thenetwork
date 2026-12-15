import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest craft a", () => {
  test("craft a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("craft a calendar invite")).toEqual({});
    expect(calendarInviteRequest("craft the calendar invite for my meeting")).toEqual({});
  });

  test("craft something else is not an invite ask", () => {
    expect(calendarInviteRequest("craft a text")).toBeUndefined();
    expect(calendarInviteRequest("craft a calendar event")).toBeUndefined();
  });
});
