import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest shape me a", () => {
  test("shape me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shape me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shape me the calendar invite for my meeting")).toEqual({});
  });

  test("shape me something else is not an invite ask", () => {
    expect(calendarInviteRequest("shape me a text")).toBeUndefined();
    expect(calendarInviteRequest("shape me a calendar event")).toBeUndefined();
  });
});
