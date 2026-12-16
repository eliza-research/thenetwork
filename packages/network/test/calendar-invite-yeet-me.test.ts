import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest yeet me a", () => {
  test("yeet me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("yeet me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("yeet me the calendar invite for my meeting")).toEqual({});
  });

  test("yeet me something else is not an invite ask", () => {
    expect(calendarInviteRequest("yeet me a text")).toBeUndefined();
    expect(calendarInviteRequest("yeet me a calendar event")).toBeUndefined();
  });
});
