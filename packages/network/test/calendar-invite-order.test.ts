import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest order a", () => {
  test("order a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("order a calendar invite")).toEqual({});
    expect(calendarInviteRequest("order the calendar invite for my meeting")).toEqual({});
  });

  test("order something else is not an invite ask", () => {
    expect(calendarInviteRequest("order a text")).toBeUndefined();
    expect(calendarInviteRequest("order a calendar event")).toBeUndefined();
  });
});
