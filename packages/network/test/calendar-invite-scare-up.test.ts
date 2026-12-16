import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest scare up a", () => {
  test("scare up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scare up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scare up the calendar invite for my meeting")).toEqual({});
  });

  test("scare up something else is not an invite ask", () => {
    expect(calendarInviteRequest("scare up a text")).toBeUndefined();
    expect(calendarInviteRequest("scare up a calendar event")).toBeUndefined();
  });
});
