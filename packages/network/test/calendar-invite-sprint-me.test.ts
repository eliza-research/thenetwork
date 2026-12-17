import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest sprint me a", () => {
  test("sprint me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sprint me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sprint me the calendar invite for my meeting")).toEqual({});
  });

  test("sprint me something else is not an invite ask", () => {
    expect(calendarInviteRequest("sprint me a text")).toBeUndefined();
    expect(calendarInviteRequest("sprint me a calendar event")).toBeUndefined();
  });
});
