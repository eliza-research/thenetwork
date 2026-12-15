import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest make me a", () => {
  test("make me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("make me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("make me the calendar invite for my meeting")).toEqual({});
  });

  test("make me something else is not an invite ask", () => {
    expect(calendarInviteRequest("make me a text")).toBeUndefined();
    expect(calendarInviteRequest("make me a calendar event")).toBeUndefined();
  });
});
