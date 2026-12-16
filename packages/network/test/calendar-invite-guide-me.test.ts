import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest guide me a", () => {
  test("guide me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("guide me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("guide me the calendar invite for my meeting")).toEqual({});
  });

  test("guide me something else is not an invite ask", () => {
    expect(calendarInviteRequest("guide me a text")).toBeUndefined();
    expect(calendarInviteRequest("guide me a calendar event")).toBeUndefined();
  });
});
