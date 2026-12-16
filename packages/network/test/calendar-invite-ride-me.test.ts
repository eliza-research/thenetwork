import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest ride me a", () => {
  test("ride me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ride me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ride me the calendar invite for my meeting")).toEqual({});
  });

  test("ride me something else is not an invite ask", () => {
    expect(calendarInviteRequest("ride me a text")).toBeUndefined();
    expect(calendarInviteRequest("ride me a calendar event")).toBeUndefined();
  });
});
