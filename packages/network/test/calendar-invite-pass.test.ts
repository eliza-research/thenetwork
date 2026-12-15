import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pass a", () => {
  test("pass a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pass a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pass the calendar invite for my meeting")).toEqual({});
  });

  test("pass something else is not an invite ask", () => {
    expect(calendarInviteRequest("pass a text")).toBeUndefined();
    expect(calendarInviteRequest("pass a calendar event")).toBeUndefined();
  });
});
