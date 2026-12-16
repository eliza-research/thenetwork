import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest nest me a", () => {
  test("nest me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("nest me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("nest me the calendar invite for my meeting")).toEqual({});
  });

  test("nest me something else is not an invite ask", () => {
    expect(calendarInviteRequest("nest me a text")).toBeUndefined();
    expect(calendarInviteRequest("nest me a calendar event")).toBeUndefined();
  });
});
