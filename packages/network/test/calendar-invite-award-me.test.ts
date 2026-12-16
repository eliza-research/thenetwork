import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest award me a", () => {
  test("award me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("award me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("award me the calendar invite for my meeting")).toEqual({});
  });

  test("award me something else is not an invite ask", () => {
    expect(calendarInviteRequest("award me a text")).toBeUndefined();
    expect(calendarInviteRequest("award me a calendar event")).toBeUndefined();
  });
});
