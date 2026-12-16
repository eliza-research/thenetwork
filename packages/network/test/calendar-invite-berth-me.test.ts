import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest berth me a", () => {
  test("berth me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("berth me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("berth me the calendar invite for my meeting")).toEqual({});
  });

  test("berth me something else is not an invite ask", () => {
    expect(calendarInviteRequest("berth me a text")).toBeUndefined();
    expect(calendarInviteRequest("berth me a calendar event")).toBeUndefined();
  });
});
