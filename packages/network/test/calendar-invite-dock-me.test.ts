import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dock me a", () => {
  test("dock me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dock me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dock me the calendar invite for my meeting")).toEqual({});
  });

  test("dock me something else is not an invite ask", () => {
    expect(calendarInviteRequest("dock me a text")).toBeUndefined();
    expect(calendarInviteRequest("dock me a calendar event")).toBeUndefined();
  });
});
