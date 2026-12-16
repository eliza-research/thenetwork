import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest point me a", () => {
  test("point me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("point me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("point me the calendar invite for my meeting")).toEqual({});
  });

  test("point me something else is not an invite ask", () => {
    expect(calendarInviteRequest("point me a text")).toBeUndefined();
    expect(calendarInviteRequest("point me a calendar event")).toBeUndefined();
  });
});
