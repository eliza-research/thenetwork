import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest sway me a", () => {
  test("sway me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sway me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sway me the calendar invite for my meeting")).toEqual({});
  });

  test("sway me something else is not an invite ask", () => {
    expect(calendarInviteRequest("sway me a text")).toBeUndefined();
    expect(calendarInviteRequest("sway me a calendar event")).toBeUndefined();
  });
});
