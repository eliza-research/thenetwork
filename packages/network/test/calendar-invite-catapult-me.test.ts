import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest catapult me a", () => {
  test("catapult me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("catapult me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("catapult me the calendar invite for my meeting")).toEqual({});
  });

  test("catapult me something else is not an invite ask", () => {
    expect(calendarInviteRequest("catapult me a text")).toBeUndefined();
    expect(calendarInviteRequest("catapult me a calendar event")).toBeUndefined();
  });
});
