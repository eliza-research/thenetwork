import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest billet me a", () => {
  test("billet me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("billet me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("billet me the calendar invite for my meeting")).toEqual({});
  });

  test("billet me something else is not an invite ask", () => {
    expect(calendarInviteRequest("billet me a text")).toBeUndefined();
    expect(calendarInviteRequest("billet me a calendar event")).toBeUndefined();
  });
});
