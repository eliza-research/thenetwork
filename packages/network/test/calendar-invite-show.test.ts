import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest show a", () => {
  test("show a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("show a calendar invite")).toEqual({});
    expect(calendarInviteRequest("show the calendar invite for my meeting")).toEqual({});
  });

  test("show something else is not an invite ask", () => {
    expect(calendarInviteRequest("show a text")).toBeUndefined();
    expect(calendarInviteRequest("show a calendar event")).toBeUndefined();
  });
});
