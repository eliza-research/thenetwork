import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest show me a", () => {
  test("show me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("show me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("show me the calendar invite for my meeting")).toEqual({});
  });

  test("show me something else is not an invite ask", () => {
    expect(calendarInviteRequest("show me a text")).toBeUndefined();
    expect(calendarInviteRequest("show me a calendar event")).toBeUndefined();
  });
});
