import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest swim me a", () => {
  test("swim me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("swim me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("swim me the calendar invite for my meeting")).toEqual({});
  });

  test("swim me something else is not an invite ask", () => {
    expect(calendarInviteRequest("swim me a text")).toBeUndefined();
    expect(calendarInviteRequest("swim me a calendar event")).toBeUndefined();
  });
});
