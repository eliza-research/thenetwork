import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest land me a", () => {
  test("land me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("land me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("land me the calendar invite for my meeting")).toEqual({});
  });

  test("land me something else is not an invite ask", () => {
    expect(calendarInviteRequest("land me a text")).toBeUndefined();
    expect(calendarInviteRequest("land me a calendar event")).toBeUndefined();
  });
});
