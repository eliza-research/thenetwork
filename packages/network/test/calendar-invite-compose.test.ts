import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest compose a", () => {
  test("compose a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("compose a calendar invite")).toEqual({});
    expect(calendarInviteRequest("compose the calendar invite for my meeting")).toEqual({});
  });

  test("compose something else is not an invite ask", () => {
    expect(calendarInviteRequest("compose a text")).toBeUndefined();
    expect(calendarInviteRequest("compose a calendar event")).toBeUndefined();
  });
});
