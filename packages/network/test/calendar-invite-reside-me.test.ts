import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest reside me a", () => {
  test("reside me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("reside me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("reside me the calendar invite for my meeting")).toEqual({});
  });

  test("reside me something else is not an invite ask", () => {
    expect(calendarInviteRequest("reside me a text")).toBeUndefined();
    expect(calendarInviteRequest("reside me a calendar event")).toBeUndefined();
  });
});
