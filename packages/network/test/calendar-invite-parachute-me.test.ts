import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest parachute me a", () => {
  test("parachute me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("parachute me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("parachute me the calendar invite for my meeting")).toEqual({});
  });

  test("parachute me something else is not an invite ask", () => {
    expect(calendarInviteRequest("parachute me a text")).toBeUndefined();
    expect(calendarInviteRequest("parachute me a calendar event")).toBeUndefined();
  });
});
