import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest bounce me a", () => {
  test("bounce me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bounce me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bounce me the calendar invite for my meeting")).toEqual({});
  });

  test("bounce me something else is not an invite ask", () => {
    expect(calendarInviteRequest("bounce me a text")).toBeUndefined();
    expect(calendarInviteRequest("bounce me a calendar event")).toBeUndefined();
  });
});
