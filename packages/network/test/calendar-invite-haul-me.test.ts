import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest haul me a", () => {
  test("haul me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("haul me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("haul me the calendar invite for my meeting")).toEqual({});
  });

  test("haul me something else is not an invite ask", () => {
    expect(calendarInviteRequest("haul me a text")).toBeUndefined();
    expect(calendarInviteRequest("haul me a calendar event")).toBeUndefined();
  });
});
