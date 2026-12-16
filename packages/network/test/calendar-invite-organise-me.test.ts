import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest organise me a", () => {
  test("organise me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("organise me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("organise me the calendar invite for my meeting")).toEqual({});
  });

  test("organise me something else is not an invite ask", () => {
    expect(calendarInviteRequest("organise me a text")).toBeUndefined();
    expect(calendarInviteRequest("organise me a calendar event")).toBeUndefined();
  });
});
