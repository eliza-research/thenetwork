import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pick me a", () => {
  test("pick me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pick me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pick me the calendar invite for my meeting")).toEqual({});
  });

  test("pick me something else is not an invite ask", () => {
    expect(calendarInviteRequest("pick me a text")).toBeUndefined();
    expect(calendarInviteRequest("pick me a calendar event")).toBeUndefined();
  });
});
