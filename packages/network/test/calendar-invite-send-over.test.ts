import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest send over a", () => {
  test("send over a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("send over a calendar invite")).toEqual({});
    expect(calendarInviteRequest("send over the calendar invite for my meeting")).toEqual({});
  });

  test("send over something else is not an invite ask", () => {
    expect(calendarInviteRequest("send over a text")).toBeUndefined();
    expect(calendarInviteRequest("send over a calendar event")).toBeUndefined();
  });
});
