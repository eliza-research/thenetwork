import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest sprawl me a", () => {
  test("sprawl me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sprawl me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sprawl me the calendar invite for my meeting")).toEqual({});
  });

  test("sprawl me something else is not an invite ask", () => {
    expect(calendarInviteRequest("sprawl me a text")).toBeUndefined();
    expect(calendarInviteRequest("sprawl me a calendar event")).toBeUndefined();
  });
});
