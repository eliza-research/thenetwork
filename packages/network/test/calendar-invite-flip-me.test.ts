import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest flip me a", () => {
  test("flip me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("flip me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("flip me the calendar invite for my meeting")).toEqual({});
  });

  test("flip me something else is not an invite ask", () => {
    expect(calendarInviteRequest("flip me a text")).toBeUndefined();
    expect(calendarInviteRequest("flip me a calendar event")).toBeUndefined();
  });
});
