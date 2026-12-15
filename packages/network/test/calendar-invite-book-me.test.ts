import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest book me a", () => {
  test("book me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("book me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("book me the calendar invite for my meeting")).toEqual({});
  });

  test("book me something else is not an invite ask", () => {
    expect(calendarInviteRequest("book me a text")).toBeUndefined();
    expect(calendarInviteRequest("book me a calendar event")).toBeUndefined();
  });
});
