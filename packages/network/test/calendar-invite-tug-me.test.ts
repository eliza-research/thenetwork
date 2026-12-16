import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest tug me a", () => {
  test("tug me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tug me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tug me the calendar invite for my meeting")).toEqual({});
  });

  test("tug me something else is not an invite ask", () => {
    expect(calendarInviteRequest("tug me a text")).toBeUndefined();
    expect(calendarInviteRequest("tug me a calendar event")).toBeUndefined();
  });
});
