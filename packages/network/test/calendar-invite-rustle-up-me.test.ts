import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest rustle up me a", () => {
  test("rustle up me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rustle up me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rustle up me the calendar invite for my meeting")).toEqual({});
  });

  test("rustle up me something else is not an invite ask", () => {
    expect(calendarInviteRequest("rustle up me a text")).toBeUndefined();
    expect(calendarInviteRequest("rustle up me a calendar event")).toBeUndefined();
  });
});
