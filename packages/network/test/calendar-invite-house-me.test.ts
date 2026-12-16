import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest house me a", () => {
  test("house me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("house me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("house me the calendar invite for my meeting")).toEqual({});
  });

  test("house me something else is not an invite ask", () => {
    expect(calendarInviteRequest("house me a text")).toBeUndefined();
    expect(calendarInviteRequest("house me a calendar event")).toBeUndefined();
  });
});
