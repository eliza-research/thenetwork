import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest situate me a", () => {
  test("situate me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("situate me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("situate me the calendar invite for my meeting")).toEqual({});
  });

  test("situate me something else is not an invite ask", () => {
    expect(calendarInviteRequest("situate me a text")).toBeUndefined();
    expect(calendarInviteRequest("situate me a calendar event")).toBeUndefined();
  });
});
