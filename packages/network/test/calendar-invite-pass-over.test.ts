import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pass over a", () => {
  test("pass over a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pass over a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pass over the calendar invite for my meeting")).toEqual({});
  });

  test("pass over something else is not an invite ask", () => {
    expect(calendarInviteRequest("pass over a text")).toBeUndefined();
    expect(calendarInviteRequest("pass over a calendar event")).toBeUndefined();
  });
});
