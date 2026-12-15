import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest hurl me a", () => {
  test("hurl me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hurl me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hurl me the calendar invite for my meeting")).toEqual({});
  });

  test("hurl me something else is not an invite ask", () => {
    expect(calendarInviteRequest("hurl me a text")).toBeUndefined();
    expect(calendarInviteRequest("hurl me a calendar event")).toBeUndefined();
  });
});
