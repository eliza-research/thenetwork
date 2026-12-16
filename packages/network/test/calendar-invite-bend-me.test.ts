import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest bend me a", () => {
  test("bend me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bend me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bend me the calendar invite for my meeting")).toEqual({});
  });

  test("bend me something else is not an invite ask", () => {
    expect(calendarInviteRequest("bend me a text")).toBeUndefined();
    expect(calendarInviteRequest("bend me a calendar event")).toBeUndefined();
  });
});
