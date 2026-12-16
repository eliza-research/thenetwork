import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest produce me a", () => {
  test("produce me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("produce me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("produce me the calendar invite for my meeting")).toEqual({});
  });

  test("produce me something else is not an invite ask", () => {
    expect(calendarInviteRequest("produce me a text")).toBeUndefined();
    expect(calendarInviteRequest("produce me a calendar event")).toBeUndefined();
  });
});
