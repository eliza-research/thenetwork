import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest fix me a", () => {
  test("fix me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fix me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fix me the calendar invite for my meeting")).toEqual({});
  });

  test("fix me something else is not an invite ask", () => {
    expect(calendarInviteRequest("fix me a text")).toBeUndefined();
    expect(calendarInviteRequest("fix me a calendar event")).toBeUndefined();
  });
});
