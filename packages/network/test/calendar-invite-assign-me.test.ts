import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest assign me a", () => {
  test("assign me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("assign me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("assign me the calendar invite for my meeting")).toEqual({});
  });

  test("assign me something else is not an invite ask", () => {
    expect(calendarInviteRequest("assign me a text")).toBeUndefined();
    expect(calendarInviteRequest("assign me a calendar event")).toBeUndefined();
  });
});
