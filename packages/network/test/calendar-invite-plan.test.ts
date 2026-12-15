import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest plan a", () => {
  test("plan a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("plan a calendar invite")).toEqual({});
    expect(calendarInviteRequest("plan the calendar invite for my meeting")).toEqual({});
  });

  test("plan something else is not an invite ask", () => {
    expect(calendarInviteRequest("plan a text")).toBeUndefined();
    expect(calendarInviteRequest("plan a calendar event")).toBeUndefined();
  });
});
