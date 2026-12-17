import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest spin me a", () => {
  test("spin me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("spin me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("spin me the calendar invite for my meeting")).toEqual({});
  });

  test("spin me something else is not an invite ask", () => {
    expect(calendarInviteRequest("spin me a text")).toBeUndefined();
    expect(calendarInviteRequest("spin me a calendar event")).toBeUndefined();
  });
});
