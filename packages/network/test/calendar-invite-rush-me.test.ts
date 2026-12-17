import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest rush me a", () => {
  test("rush me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rush me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rush me the calendar invite for my meeting")).toEqual({});
  });

  test("rush me something else is not an invite ask", () => {
    expect(calendarInviteRequest("rush me a text")).toBeUndefined();
    expect(calendarInviteRequest("rush me a calendar event")).toBeUndefined();
  });
});
