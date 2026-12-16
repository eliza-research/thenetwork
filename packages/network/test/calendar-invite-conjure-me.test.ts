import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest conjure me a", () => {
  test("conjure me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conjure me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conjure me the calendar invite for my meeting")).toEqual({});
  });

  test("conjure me something else is not an invite ask", () => {
    expect(calendarInviteRequest("conjure me a text")).toBeUndefined();
    expect(calendarInviteRequest("conjure me a calendar event")).toBeUndefined();
  });
});
