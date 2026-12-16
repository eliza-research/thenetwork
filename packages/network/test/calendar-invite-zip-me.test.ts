import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest zip me a", () => {
  test("zip me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("zip me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("zip me the calendar invite for my meeting")).toEqual({});
  });

  test("zip me something else is not an invite ask", () => {
    expect(calendarInviteRequest("zip me a text")).toBeUndefined();
    expect(calendarInviteRequest("zip me a calendar event")).toBeUndefined();
  });
});
