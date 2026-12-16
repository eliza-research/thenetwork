import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest tow me a", () => {
  test("tow me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tow me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tow me the calendar invite for my meeting")).toEqual({});
  });

  test("tow me something else is not an invite ask", () => {
    expect(calendarInviteRequest("tow me a text")).toBeUndefined();
    expect(calendarInviteRequest("tow me a calendar event")).toBeUndefined();
  });
});
