import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest wave me a", () => {
  test("wave me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wave me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wave me the calendar invite for my meeting")).toEqual({});
  });

  test("wave me something else is not an invite ask", () => {
    expect(calendarInviteRequest("wave me a text")).toBeUndefined();
    expect(calendarInviteRequest("wave me a calendar event")).toBeUndefined();
  });
});
