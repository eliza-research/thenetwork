import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lift me a", () => {
  test("lift me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lift me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lift me the calendar invite for my meeting")).toEqual({});
  });

  test("lift me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lift me a text")).toBeUndefined();
    expect(calendarInviteRequest("lift me a calendar event")).toBeUndefined();
  });
});
