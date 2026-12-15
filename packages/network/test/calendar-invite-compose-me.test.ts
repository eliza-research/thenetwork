import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest compose me a", () => {
  test("compose me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("compose me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("compose me the calendar invite for my meeting")).toEqual({});
  });

  test("compose me something else is not an invite ask", () => {
    expect(calendarInviteRequest("compose me a text")).toBeUndefined();
    expect(calendarInviteRequest("compose me a calendar event")).toBeUndefined();
  });
});
