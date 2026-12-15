import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest call me a", () => {
  test("call me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("call me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("call me the calendar invite for my meeting")).toEqual({});
  });

  test("call me something else is not an invite ask", () => {
    expect(calendarInviteRequest("call me a text")).toBeUndefined();
    expect(calendarInviteRequest("call me a calendar event")).toBeUndefined();
  });
});
