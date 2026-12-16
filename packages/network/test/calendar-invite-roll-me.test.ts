import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest roll me a", () => {
  test("roll me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("roll me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("roll me the calendar invite for my meeting")).toEqual({});
  });

  test("roll me something else is not an invite ask", () => {
    expect(calendarInviteRequest("roll me a text")).toBeUndefined();
    expect(calendarInviteRequest("roll me a calendar event")).toBeUndefined();
  });
});
