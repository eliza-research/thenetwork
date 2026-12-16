import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest march me a", () => {
  test("march me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("march me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("march me the calendar invite for my meeting")).toEqual({});
  });

  test("march me something else is not an invite ask", () => {
    expect(calendarInviteRequest("march me a text")).toBeUndefined();
    expect(calendarInviteRequest("march me a calendar event")).toBeUndefined();
  });
});
