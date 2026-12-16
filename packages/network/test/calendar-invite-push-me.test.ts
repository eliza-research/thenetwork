import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest push me a", () => {
  test("push me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("push me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("push me the calendar invite for my meeting")).toEqual({});
  });

  test("push me something else is not an invite ask", () => {
    expect(calendarInviteRequest("push me a text")).toBeUndefined();
    expect(calendarInviteRequest("push me a calendar event")).toBeUndefined();
  });
});
