import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest courier me a", () => {
  test("courier me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("courier me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("courier me the calendar invite for my meeting")).toEqual({});
  });

  test("courier me something else is not an invite ask", () => {
    expect(calendarInviteRequest("courier me a text")).toBeUndefined();
    expect(calendarInviteRequest("courier me a calendar event")).toBeUndefined();
  });
});
