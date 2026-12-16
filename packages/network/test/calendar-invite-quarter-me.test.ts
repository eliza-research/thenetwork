import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest quarter me a", () => {
  test("quarter me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("quarter me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("quarter me the calendar invite for my meeting")).toEqual({});
  });

  test("quarter me something else is not an invite ask", () => {
    expect(calendarInviteRequest("quarter me a text")).toBeUndefined();
    expect(calendarInviteRequest("quarter me a calendar event")).toBeUndefined();
  });
});
