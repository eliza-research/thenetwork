import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest swing me a", () => {
  test("swing me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("swing me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("swing me the calendar invite for my meeting")).toEqual({});
  });

  test("swing me something else is not an invite ask", () => {
    expect(calendarInviteRequest("swing me a text")).toBeUndefined();
    expect(calendarInviteRequest("swing me a calendar event")).toBeUndefined();
  });
});
