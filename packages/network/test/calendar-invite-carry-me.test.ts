import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest carry me a", () => {
  test("carry me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("carry me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("carry me the calendar invite for my meeting")).toEqual({});
  });

  test("carry me something else is not an invite ask", () => {
    expect(calendarInviteRequest("carry me a text")).toBeUndefined();
    expect(calendarInviteRequest("carry me a calendar event")).toBeUndefined();
  });
});
