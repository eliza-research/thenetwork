import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest raise me a", () => {
  test("raise me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("raise me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("raise me the calendar invite for my meeting")).toEqual({});
  });

  test("raise me something else is not an invite ask", () => {
    expect(calendarInviteRequest("raise me a text")).toBeUndefined();
    expect(calendarInviteRequest("raise me a calendar event")).toBeUndefined();
  });
});
