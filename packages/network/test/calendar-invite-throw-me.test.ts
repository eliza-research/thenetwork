import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest throw me a", () => {
  test("throw me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("throw me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("throw me the calendar invite for my meeting")).toEqual({});
  });

  test("throw me something else is not an invite ask", () => {
    expect(calendarInviteRequest("throw me a text")).toBeUndefined();
    expect(calendarInviteRequest("throw me a calendar event")).toBeUndefined();
  });
});
