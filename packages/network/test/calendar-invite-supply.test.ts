import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest supply a", () => {
  test("supply a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("supply a calendar invite")).toEqual({});
    expect(calendarInviteRequest("supply the calendar invite for my meeting")).toEqual({});
  });

  test("supply something else is not an invite ask", () => {
    expect(calendarInviteRequest("supply a text")).toBeUndefined();
    expect(calendarInviteRequest("supply a calendar event")).toBeUndefined();
  });
});
