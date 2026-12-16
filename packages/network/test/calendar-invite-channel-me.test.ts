import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest channel me a", () => {
  test("channel me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("channel me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("channel me the calendar invite for my meeting")).toEqual({});
  });

  test("channel me something else is not an invite ask", () => {
    expect(calendarInviteRequest("channel me a text")).toBeUndefined();
    expect(calendarInviteRequest("channel me a calendar event")).toBeUndefined();
  });
});
