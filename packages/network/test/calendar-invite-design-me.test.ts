import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest design me a", () => {
  test("design me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("design me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("design me the calendar invite for my meeting")).toEqual({});
  });

  test("design me something else is not an invite ask", () => {
    expect(calendarInviteRequest("design me a text")).toBeUndefined();
    expect(calendarInviteRequest("design me a calendar event")).toBeUndefined();
  });
});
