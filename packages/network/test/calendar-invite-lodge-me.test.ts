import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lodge me a", () => {
  test("lodge me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lodge me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lodge me the calendar invite for my meeting")).toEqual({});
  });

  test("lodge me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lodge me a text")).toBeUndefined();
    expect(calendarInviteRequest("lodge me a calendar event")).toBeUndefined();
  });
});
