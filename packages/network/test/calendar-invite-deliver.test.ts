import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest deliver a", () => {
  test("deliver a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("deliver a calendar invite")).toEqual({});
    expect(calendarInviteRequest("deliver the calendar invite for my meeting")).toEqual({});
  });

  test("deliver something else is not an invite ask", () => {
    expect(calendarInviteRequest("deliver a text")).toBeUndefined();
    expect(calendarInviteRequest("deliver a calendar event")).toBeUndefined();
  });
});
