import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest form me a", () => {
  test("form me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("form me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("form me the calendar invite for my meeting")).toEqual({});
  });

  test("form me something else is not an invite ask", () => {
    expect(calendarInviteRequest("form me a text")).toBeUndefined();
    expect(calendarInviteRequest("form me a calendar event")).toBeUndefined();
  });
});
