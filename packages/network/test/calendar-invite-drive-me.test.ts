import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest drive me a", () => {
  test("drive me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drive me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drive me the calendar invite for my meeting")).toEqual({});
  });

  test("drive me something else is not an invite ask", () => {
    expect(calendarInviteRequest("drive me a text")).toBeUndefined();
    expect(calendarInviteRequest("drive me a calendar event")).toBeUndefined();
  });
});
