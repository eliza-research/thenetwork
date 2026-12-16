import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest place me a", () => {
  test("place me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("place me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("place me the calendar invite for my meeting")).toEqual({});
  });

  test("place me something else is not an invite ask", () => {
    expect(calendarInviteRequest("place me a text")).toBeUndefined();
    expect(calendarInviteRequest("place me a calendar event")).toBeUndefined();
  });
});
