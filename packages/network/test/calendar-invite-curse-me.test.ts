import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest curse me a", () => {
  test("curse me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("curse me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("curse me the calendar invite for my meeting")).toEqual({});
  });

  test("curse me something else is not an invite ask", () => {
    expect(calendarInviteRequest("curse me a text")).toBeUndefined();
    expect(calendarInviteRequest("curse me a calendar event")).toBeUndefined();
  });
});
