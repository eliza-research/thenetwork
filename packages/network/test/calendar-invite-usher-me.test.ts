import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest usher me a", () => {
  test("usher me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("usher me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("usher me the calendar invite for my meeting")).toEqual({});
  });

  test("usher me something else is not an invite ask", () => {
    expect(calendarInviteRequest("usher me a text")).toBeUndefined();
    expect(calendarInviteRequest("usher me a calendar event")).toBeUndefined();
  });
});
