import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest kick me a", () => {
  test("kick me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("kick me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("kick me the calendar invite for my meeting")).toEqual({});
  });

  test("kick me something else is not an invite ask", () => {
    expect(calendarInviteRequest("kick me a text")).toBeUndefined();
    expect(calendarInviteRequest("kick me a calendar event")).toBeUndefined();
  });
});
