import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest stoop me a", () => {
  test("stoop me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stoop me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stoop me the calendar invite for my meeting")).toEqual({});
  });

  test("stoop me something else is not an invite ask", () => {
    expect(calendarInviteRequest("stoop me a text")).toBeUndefined();
    expect(calendarInviteRequest("stoop me a calendar event")).toBeUndefined();
  });
});
