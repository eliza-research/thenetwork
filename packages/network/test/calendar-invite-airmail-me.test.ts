import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest airmail me a", () => {
  test("airmail me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("airmail me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("airmail me the calendar invite for my meeting")).toEqual({});
  });

  test("airmail me something else is not an invite ask", () => {
    expect(calendarInviteRequest("airmail me a text")).toBeUndefined();
    expect(calendarInviteRequest("airmail me a calendar event")).toBeUndefined();
  });
});
