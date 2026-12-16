import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest craft me a", () => {
  test("craft me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("craft me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("craft me the calendar invite for my meeting")).toEqual({});
  });

  test("craft me something else is not an invite ask", () => {
    expect(calendarInviteRequest("craft me a text")).toBeUndefined();
    expect(calendarInviteRequest("craft me a calendar event")).toBeUndefined();
  });
});
