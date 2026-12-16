import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest cast me a", () => {
  test("cast me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cast me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cast me the calendar invite for my meeting")).toEqual({});
  });

  test("cast me something else is not an invite ask", () => {
    expect(calendarInviteRequest("cast me a text")).toBeUndefined();
    expect(calendarInviteRequest("cast me a calendar event")).toBeUndefined();
  });
});
