import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lower me a", () => {
  test("lower me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lower me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lower me the calendar invite for my meeting")).toEqual({});
  });

  test("lower me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lower me a text")).toBeUndefined();
    expect(calendarInviteRequest("lower me a calendar event")).toBeUndefined();
  });
});
