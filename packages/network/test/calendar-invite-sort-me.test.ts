import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest sort me a", () => {
  test("sort me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sort me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sort me the calendar invite for my meeting")).toEqual({});
  });

  test("sort me something else is not an invite ask", () => {
    expect(calendarInviteRequest("sort me a text")).toBeUndefined();
    expect(calendarInviteRequest("sort me a calendar event")).toBeUndefined();
  });
});
