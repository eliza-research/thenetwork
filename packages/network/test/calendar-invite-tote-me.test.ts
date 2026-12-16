import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest tote me a", () => {
  test("tote me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tote me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tote me the calendar invite for my meeting")).toEqual({});
  });

  test("tote me something else is not an invite ask", () => {
    expect(calendarInviteRequest("tote me a text")).toBeUndefined();
    expect(calendarInviteRequest("tote me a calendar event")).toBeUndefined();
  });
});
