import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest rotate me a", () => {
  test("rotate me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rotate me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rotate me the calendar invite for my meeting")).toEqual({});
  });

  test("rotate me something else is not an invite ask", () => {
    expect(calendarInviteRequest("rotate me a text")).toBeUndefined();
    expect(calendarInviteRequest("rotate me a calendar event")).toBeUndefined();
  });
});
