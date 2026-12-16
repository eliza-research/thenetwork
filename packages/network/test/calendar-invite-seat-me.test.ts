import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest seat me a", () => {
  test("seat me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("seat me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("seat me the calendar invite for my meeting")).toEqual({});
  });

  test("seat me something else is not an invite ask", () => {
    expect(calendarInviteRequest("seat me a text")).toBeUndefined();
    expect(calendarInviteRequest("seat me a calendar event")).toBeUndefined();
  });
});
