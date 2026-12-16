import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest nudge me a", () => {
  test("nudge me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("nudge me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("nudge me the calendar invite for my meeting")).toEqual({});
  });

  test("nudge me something else is not an invite ask", () => {
    expect(calendarInviteRequest("nudge me a text")).toBeUndefined();
    expect(calendarInviteRequest("nudge me a calendar event")).toBeUndefined();
  });
});
