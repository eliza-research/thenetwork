import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest supply me a", () => {
  test("supply me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("supply me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("supply me the calendar invite for my meeting")).toEqual({});
  });

  test("supply me something else is not an invite ask", () => {
    expect(calendarInviteRequest("supply me a text")).toBeUndefined();
    expect(calendarInviteRequest("supply me a calendar event")).toBeUndefined();
  });
});
