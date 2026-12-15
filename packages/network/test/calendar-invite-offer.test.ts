import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest offer a", () => {
  test("offer a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("offer a calendar invite")).toEqual({});
    expect(calendarInviteRequest("offer the calendar invite for my meeting")).toEqual({});
  });

  test("offer something else is not an invite ask", () => {
    expect(calendarInviteRequest("offer a text")).toBeUndefined();
    expect(calendarInviteRequest("offer a calendar event")).toBeUndefined();
  });
});
