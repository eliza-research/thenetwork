import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pitch me a", () => {
  test("pitch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pitch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pitch me the calendar invite for my meeting")).toEqual({});
  });

  test("pitch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("pitch me a text")).toBeUndefined();
    expect(calendarInviteRequest("pitch me a calendar event")).toBeUndefined();
  });
});
