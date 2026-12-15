import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest sling me a", () => {
  test("sling me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sling me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sling me the calendar invite for my meeting")).toEqual({});
  });

  test("sling me something else is not an invite ask", () => {
    expect(calendarInviteRequest("sling me a text")).toBeUndefined();
    expect(calendarInviteRequest("sling me a calendar event")).toBeUndefined();
  });
});
