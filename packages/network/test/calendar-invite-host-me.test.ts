import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest host me a", () => {
  test("host me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("host me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("host me the calendar invite for my meeting")).toEqual({});
  });

  test("host me something else is not an invite ask", () => {
    expect(calendarInviteRequest("host me a text")).toBeUndefined();
    expect(calendarInviteRequest("host me a calendar event")).toBeUndefined();
  });
});
