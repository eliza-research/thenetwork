import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest buzz me a", () => {
  test("buzz me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("buzz me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("buzz me the calendar invite for my meeting")).toEqual({});
  });

  test("buzz me something else is not an invite ask", () => {
    expect(calendarInviteRequest("buzz me a text")).toBeUndefined();
    expect(calendarInviteRequest("buzz me a calendar event")).toBeUndefined();
  });
});
