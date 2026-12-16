import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest transport me a", () => {
  test("transport me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("transport me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("transport me the calendar invite for my meeting")).toEqual({});
  });

  test("transport me something else is not an invite ask", () => {
    expect(calendarInviteRequest("transport me a text")).toBeUndefined();
    expect(calendarInviteRequest("transport me a calendar event")).toBeUndefined();
  });
});
