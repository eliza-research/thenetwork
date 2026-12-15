import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest create me a", () => {
  test("create me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("create me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("create me the calendar invite for my meeting")).toEqual({});
  });

  test("create me something else is not an invite ask", () => {
    expect(calendarInviteRequest("create me a text")).toBeUndefined();
    expect(calendarInviteRequest("create me a calendar event")).toBeUndefined();
  });
});
