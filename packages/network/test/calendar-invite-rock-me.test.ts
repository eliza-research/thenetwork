import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest rock me a", () => {
  test("rock me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rock me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rock me the calendar invite for my meeting")).toEqual({});
  });

  test("rock me something else is not an invite ask", () => {
    expect(calendarInviteRequest("rock me a text")).toBeUndefined();
    expect(calendarInviteRequest("rock me a calendar event")).toBeUndefined();
  });
});
