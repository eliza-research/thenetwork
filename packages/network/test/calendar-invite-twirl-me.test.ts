import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest twirl me a", () => {
  test("twirl me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("twirl me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("twirl me the calendar invite for my meeting")).toEqual({});
  });

  test("twirl me something else is not an invite ask", () => {
    expect(calendarInviteRequest("twirl me a text")).toBeUndefined();
    expect(calendarInviteRequest("twirl me a calendar event")).toBeUndefined();
  });
});
