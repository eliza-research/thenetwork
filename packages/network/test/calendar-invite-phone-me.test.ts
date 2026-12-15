import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest phone me a", () => {
  test("phone me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("phone me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("phone me the calendar invite for my meeting")).toEqual({});
  });

  test("phone me something else is not an invite ask", () => {
    expect(calendarInviteRequest("phone me a text")).toBeUndefined();
    expect(calendarInviteRequest("phone me a calendar event")).toBeUndefined();
  });
});
