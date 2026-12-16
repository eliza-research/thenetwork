import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest scare me a", () => {
  test("scare me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scare me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scare me the calendar invite for my meeting")).toEqual({});
  });

  test("scare me something else is not an invite ask", () => {
    expect(calendarInviteRequest("scare me a text")).toBeUndefined();
    expect(calendarInviteRequest("scare me a calendar event")).toBeUndefined();
  });
});
