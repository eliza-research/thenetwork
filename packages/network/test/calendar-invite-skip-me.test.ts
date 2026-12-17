import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest skip me a", () => {
  test("skip me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("skip me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("skip me the calendar invite for my meeting")).toEqual({});
  });

  test("skip me something else is not an invite ask", () => {
    expect(calendarInviteRequest("skip me a text")).toBeUndefined();
    expect(calendarInviteRequest("skip me a calendar event")).toBeUndefined();
  });
});
