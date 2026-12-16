import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lean me a", () => {
  test("lean me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lean me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lean me the calendar invite for my meeting")).toEqual({});
  });

  test("lean me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lean me a text")).toBeUndefined();
    expect(calendarInviteRequest("lean me a calendar event")).toBeUndefined();
  });
});
