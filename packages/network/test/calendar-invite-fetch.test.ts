import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest fetch a", () => {
  test("fetch a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fetch a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fetch the calendar invite for my meeting")).toEqual({});
  });

  test("fetch something else is not an invite ask", () => {
    expect(calendarInviteRequest("fetch a text")).toBeUndefined();
    expect(calendarInviteRequest("fetch a calendar event")).toBeUndefined();
  });
});
