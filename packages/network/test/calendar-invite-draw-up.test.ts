import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest draw up a", () => {
  test("draw up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("draw up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("draw up the calendar invite for my meeting")).toEqual({});
  });

  test("draw up something else is not an invite ask", () => {
    expect(calendarInviteRequest("draw up a text")).toBeUndefined();
    expect(calendarInviteRequest("draw up a calendar event")).toBeUndefined();
  });
});
