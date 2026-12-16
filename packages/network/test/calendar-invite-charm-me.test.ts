import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest charm me a", () => {
  test("charm me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("charm me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("charm me the calendar invite for my meeting")).toEqual({});
  });

  test("charm me something else is not an invite ask", () => {
    expect(calendarInviteRequest("charm me a text")).toBeUndefined();
    expect(calendarInviteRequest("charm me a calendar event")).toBeUndefined();
  });
});
