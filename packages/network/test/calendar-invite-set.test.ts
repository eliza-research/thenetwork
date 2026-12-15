import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest set a", () => {
  test("set a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("set a calendar invite")).toEqual({});
    expect(calendarInviteRequest("set the calendar invite for my meeting")).toEqual({});
  });

  test("set something else is not an invite ask", () => {
    expect(calendarInviteRequest("set a text")).toBeUndefined();
    expect(calendarInviteRequest("set a calendar event")).toBeUndefined();
  });
});
