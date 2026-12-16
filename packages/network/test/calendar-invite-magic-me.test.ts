import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest magic me a", () => {
  test("magic me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("magic me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("magic me the calendar invite for my meeting")).toEqual({});
  });

  test("magic me something else is not an invite ask", () => {
    expect(calendarInviteRequest("magic me a text")).toBeUndefined();
    expect(calendarInviteRequest("magic me a calendar event")).toBeUndefined();
  });
});
