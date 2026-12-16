import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest launch me a", () => {
  test("launch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("launch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("launch me the calendar invite for my meeting")).toEqual({});
  });

  test("launch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("launch me a text")).toBeUndefined();
    expect(calendarInviteRequest("launch me a calendar event")).toBeUndefined();
  });
});
