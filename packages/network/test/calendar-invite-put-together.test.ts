import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest put together a", () => {
  test("put together a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("put together a calendar invite")).toEqual({});
    expect(calendarInviteRequest("put together the calendar invite for my meeting")).toEqual({});
  });

  test("put together something else is not an invite ask", () => {
    expect(calendarInviteRequest("put together a text")).toBeUndefined();
    expect(calendarInviteRequest("put together a calendar event")).toBeUndefined();
  });
});
