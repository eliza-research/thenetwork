import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest produce a", () => {
  test("produce a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("produce a calendar invite")).toEqual({});
    expect(calendarInviteRequest("produce the calendar invite for my meeting")).toEqual({});
  });

  test("produce something else is not an invite ask", () => {
    expect(calendarInviteRequest("produce a text")).toBeUndefined();
    expect(calendarInviteRequest("produce a calendar event")).toBeUndefined();
  });
});
