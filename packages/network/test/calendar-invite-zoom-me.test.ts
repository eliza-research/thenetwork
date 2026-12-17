import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest zoom me a", () => {
  test("zoom me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("zoom me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("zoom me the calendar invite for my meeting")).toEqual({});
  });

  test("zoom me something else is not an invite ask", () => {
    expect(calendarInviteRequest("zoom me a text")).toBeUndefined();
    expect(calendarInviteRequest("zoom me a calendar event")).toBeUndefined();
  });
});
