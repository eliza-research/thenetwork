import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest ship me a", () => {
  test("ship me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ship me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ship me the calendar invite for my meeting")).toEqual({});
  });

  test("ship me something else is not an invite ask", () => {
    expect(calendarInviteRequest("ship me a text")).toBeUndefined();
    expect(calendarInviteRequest("ship me a calendar event")).toBeUndefined();
  });
});
