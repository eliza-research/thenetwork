import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest stand me a", () => {
  test("stand me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stand me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stand me the calendar invite for my meeting")).toEqual({});
  });

  test("stand me something else is not an invite ask", () => {
    expect(calendarInviteRequest("stand me a text")).toBeUndefined();
    expect(calendarInviteRequest("stand me a calendar event")).toBeUndefined();
  });
});
