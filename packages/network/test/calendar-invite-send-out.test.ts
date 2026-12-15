import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest send out a", () => {
  test("send out a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("send out a calendar invite")).toEqual({});
    expect(calendarInviteRequest("send out the calendar invite for my meeting")).toEqual({});
  });

  test("send out something else is not an invite ask", () => {
    expect(calendarInviteRequest("send out a text")).toBeUndefined();
    expect(calendarInviteRequest("send out a calendar event")).toBeUndefined();
  });
});
