import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest prepare me a", () => {
  test("prepare me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prepare me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prepare me the calendar invite for my meeting")).toEqual({});
  });

  test("prepare me something else is not an invite ask", () => {
    expect(calendarInviteRequest("prepare me a text")).toBeUndefined();
    expect(calendarInviteRequest("prepare me a calendar event")).toBeUndefined();
  });
});
