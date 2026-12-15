import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest slip me a", () => {
  test("slip me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("slip me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("slip me the calendar invite for my meeting")).toEqual({});
  });

  test("slip me something else is not an invite ask", () => {
    expect(calendarInviteRequest("slip me a text")).toBeUndefined();
    expect(calendarInviteRequest("slip me a calendar event")).toBeUndefined();
  });
});
