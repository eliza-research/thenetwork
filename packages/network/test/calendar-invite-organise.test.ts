import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest organise a", () => {
  test("organise a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("organise a calendar invite")).toEqual({});
    expect(calendarInviteRequest("organise the calendar invite for my meeting")).toEqual({});
  });

  test("organise something else is not an invite ask", () => {
    expect(calendarInviteRequest("organise a text")).toBeUndefined();
    expect(calendarInviteRequest("organise a calendar event")).toBeUndefined();
  });
});
