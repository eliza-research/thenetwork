import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest fling me a", () => {
  test("fling me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fling me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fling me the calendar invite for my meeting")).toEqual({});
  });

  test("fling me something else is not an invite ask", () => {
    expect(calendarInviteRequest("fling me a text")).toBeUndefined();
    expect(calendarInviteRequest("fling me a calendar event")).toBeUndefined();
  });
});
