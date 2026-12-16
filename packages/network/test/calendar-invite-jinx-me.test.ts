import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest jinx me a", () => {
  test("jinx me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jinx me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jinx me the calendar invite for my meeting")).toEqual({});
  });

  test("jinx me something else is not an invite ask", () => {
    expect(calendarInviteRequest("jinx me a text")).toBeUndefined();
    expect(calendarInviteRequest("jinx me a calendar event")).toBeUndefined();
  });
});
