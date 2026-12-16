import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest conjure up me a", () => {
  test("conjure up me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conjure up me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conjure up me the calendar invite for my meeting")).toEqual({});
  });

  test("conjure up me something else is not an invite ask", () => {
    expect(calendarInviteRequest("conjure up me a text")).toBeUndefined();
    expect(calendarInviteRequest("conjure up me a calendar event")).toBeUndefined();
  });
});
