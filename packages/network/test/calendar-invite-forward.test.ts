import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest forward a", () => {
  test("forward a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("forward a calendar invite")).toEqual({});
    expect(calendarInviteRequest("forward the calendar invite for my meeting")).toEqual({});
  });

  test("forward something else is not an invite ask", () => {
    expect(calendarInviteRequest("forward a text")).toBeUndefined();
    expect(calendarInviteRequest("forward a calendar event")).toBeUndefined();
  });
});
