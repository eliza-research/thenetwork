import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest race me a", () => {
  test("race me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("race me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("race me the calendar invite for my meeting")).toEqual({});
  });

  test("race me something else is not an invite ask", () => {
    expect(calendarInviteRequest("race me a text")).toBeUndefined();
    expect(calendarInviteRequest("race me a calendar event")).toBeUndefined();
  });
});
