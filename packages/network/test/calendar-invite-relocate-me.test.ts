import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest relocate me a", () => {
  test("relocate me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("relocate me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("relocate me the calendar invite for my meeting")).toEqual({});
  });

  test("relocate me something else is not an invite ask", () => {
    expect(calendarInviteRequest("relocate me a text")).toBeUndefined();
    expect(calendarInviteRequest("relocate me a calendar event")).toBeUndefined();
  });
});
