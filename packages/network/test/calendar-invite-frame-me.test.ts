import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest frame me a", () => {
  test("frame me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("frame me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("frame me the calendar invite for my meeting")).toEqual({});
  });

  test("frame me something else is not an invite ask", () => {
    expect(calendarInviteRequest("frame me a text")).toBeUndefined();
    expect(calendarInviteRequest("frame me a calendar event")).toBeUndefined();
  });
});
