import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest navigate me a", () => {
  test("navigate me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("navigate me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("navigate me the calendar invite for my meeting")).toEqual({});
  });

  test("navigate me something else is not an invite ask", () => {
    expect(calendarInviteRequest("navigate me a text")).toBeUndefined();
    expect(calendarInviteRequest("navigate me a calendar event")).toBeUndefined();
  });
});
