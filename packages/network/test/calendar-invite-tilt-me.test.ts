import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest tilt me a", () => {
  test("tilt me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tilt me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tilt me the calendar invite for my meeting")).toEqual({});
  });

  test("tilt me something else is not an invite ask", () => {
    expect(calendarInviteRequest("tilt me a text")).toBeUndefined();
    expect(calendarInviteRequest("tilt me a calendar event")).toBeUndefined();
  });
});
