import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest nestle me a", () => {
  test("nestle me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("nestle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("nestle me the calendar invite for my meeting")).toEqual({});
  });

  test("nestle me something else is not an invite ask", () => {
    expect(calendarInviteRequest("nestle me a text")).toBeUndefined();
    expect(calendarInviteRequest("nestle me a calendar event")).toBeUndefined();
  });
});
