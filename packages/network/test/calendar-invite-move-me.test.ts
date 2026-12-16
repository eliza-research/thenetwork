import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest move me a", () => {
  test("move me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("move me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("move me the calendar invite for my meeting")).toEqual({});
  });

  test("move me something else is not an invite ask", () => {
    expect(calendarInviteRequest("move me a text")).toBeUndefined();
    expect(calendarInviteRequest("move me a calendar event")).toBeUndefined();
  });
});
