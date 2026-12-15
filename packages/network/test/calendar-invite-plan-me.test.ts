import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest plan me a", () => {
  test("plan me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("plan me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("plan me the calendar invite for my meeting")).toEqual({});
  });

  test("plan me something else is not an invite ask", () => {
    expect(calendarInviteRequest("plan me a text")).toBeUndefined();
    expect(calendarInviteRequest("plan me a calendar event")).toBeUndefined();
  });
});
