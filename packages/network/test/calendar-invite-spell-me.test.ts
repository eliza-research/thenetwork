import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest spell me a", () => {
  test("spell me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("spell me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("spell me the calendar invite for my meeting")).toEqual({});
  });

  test("spell me something else is not an invite ask", () => {
    expect(calendarInviteRequest("spell me a text")).toBeUndefined();
    expect(calendarInviteRequest("spell me a calendar event")).toBeUndefined();
  });
});
