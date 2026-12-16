import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest snag me a", () => {
  test("snag me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("snag me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("snag me the calendar invite for my meeting")).toEqual({});
  });

  test("snag me something else is not an invite ask", () => {
    expect(calendarInviteRequest("snag me a text")).toBeUndefined();
    expect(calendarInviteRequest("snag me a calendar event")).toBeUndefined();
  });
});
