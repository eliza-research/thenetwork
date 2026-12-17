import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest jiggle me a", () => {
  test("jiggle me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jiggle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jiggle me the calendar invite for my meeting")).toEqual({});
  });

  test("jiggle me something else is not an invite ask", () => {
    expect(calendarInviteRequest("jiggle me a text")).toBeUndefined();
    expect(calendarInviteRequest("jiggle me a calendar event")).toBeUndefined();
  });
});
