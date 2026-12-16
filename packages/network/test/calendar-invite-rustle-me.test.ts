import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest rustle me a", () => {
  test("rustle me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rustle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rustle me the calendar invite for my meeting")).toEqual({});
  });

  test("rustle me something else is not an invite ask", () => {
    expect(calendarInviteRequest("rustle me a text")).toBeUndefined();
    expect(calendarInviteRequest("rustle me a calendar event")).toBeUndefined();
  });
});
