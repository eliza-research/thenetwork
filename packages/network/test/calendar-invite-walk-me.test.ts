import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest walk me a", () => {
  test("walk me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("walk me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("walk me the calendar invite for my meeting")).toEqual({});
  });

  test("walk me something else is not an invite ask", () => {
    expect(calendarInviteRequest("walk me a text")).toBeUndefined();
    expect(calendarInviteRequest("walk me a calendar event")).toBeUndefined();
  });
});
