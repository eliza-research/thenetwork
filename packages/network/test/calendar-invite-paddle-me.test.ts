import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest paddle me a", () => {
  test("paddle me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("paddle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("paddle me the calendar invite for my meeting")).toEqual({});
  });

  test("paddle me something else is not an invite ask", () => {
    expect(calendarInviteRequest("paddle me a text")).toBeUndefined();
    expect(calendarInviteRequest("paddle me a calendar event")).toBeUndefined();
  });
});
