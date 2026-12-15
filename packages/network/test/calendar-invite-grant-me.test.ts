import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest grant me a", () => {
  test("grant me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("grant me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("grant me the calendar invite for my meeting")).toEqual({});
  });

  test("grant me something else is not an invite ask", () => {
    expect(calendarInviteRequest("grant me a text")).toBeUndefined();
    expect(calendarInviteRequest("grant me a calendar event")).toBeUndefined();
  });
});
