import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest bunk me a", () => {
  test("bunk me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bunk me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bunk me the calendar invite for my meeting")).toEqual({});
  });

  test("bunk me something else is not an invite ask", () => {
    expect(calendarInviteRequest("bunk me a text")).toBeUndefined();
    expect(calendarInviteRequest("bunk me a calendar event")).toBeUndefined();
  });
});
