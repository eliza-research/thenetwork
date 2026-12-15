import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest fetch me a", () => {
  test("fetch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fetch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fetch me the calendar invite for my meeting")).toEqual({});
  });

  test("fetch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("fetch me a text")).toBeUndefined();
    expect(calendarInviteRequest("fetch me a calendar event")).toBeUndefined();
  });
});
