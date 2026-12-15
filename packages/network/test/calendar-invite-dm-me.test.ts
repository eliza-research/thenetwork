import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dm me a", () => {
  test("dm me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dm me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dm me the calendar invite for my meeting")).toEqual({});
  });

  test("dm me something else is not an invite ask", () => {
    expect(calendarInviteRequest("dm me a text")).toBeUndefined();
    expect(calendarInviteRequest("dm me a calendar event")).toBeUndefined();
  });
});
