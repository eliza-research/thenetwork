import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest hand over a", () => {
  test("hand over a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hand over a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hand over the calendar invite for my meeting")).toEqual({});
  });

  test("hand over something else is not an invite ask", () => {
    expect(calendarInviteRequest("hand over a text")).toBeUndefined();
    expect(calendarInviteRequest("hand over a calendar event")).toBeUndefined();
  });
});
