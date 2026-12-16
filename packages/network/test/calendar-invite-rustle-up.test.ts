import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest rustle up a", () => {
  test("rustle up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rustle up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rustle up the calendar invite for my meeting")).toEqual({});
  });

  test("rustle up something else is not an invite ask", () => {
    expect(calendarInviteRequest("rustle up a text")).toBeUndefined();
    expect(calendarInviteRequest("rustle up a calendar event")).toBeUndefined();
  });
});
