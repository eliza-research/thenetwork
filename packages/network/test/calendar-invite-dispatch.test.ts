import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dispatch a", () => {
  test("dispatch a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dispatch a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dispatch the calendar invite for my meeting")).toEqual({});
  });

  test("dispatch something else is not an invite ask", () => {
    expect(calendarInviteRequest("dispatch a text")).toBeUndefined();
    expect(calendarInviteRequest("dispatch a calendar event")).toBeUndefined();
  });
});
