import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest roost me a", () => {
  test("roost me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("roost me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("roost me the calendar invite for my meeting")).toEqual({});
  });

  test("roost me something else is not an invite ask", () => {
    expect(calendarInviteRequest("roost me a text")).toBeUndefined();
    expect(calendarInviteRequest("roost me a calendar event")).toBeUndefined();
  });
});
