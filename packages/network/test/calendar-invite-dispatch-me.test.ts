import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dispatch me a", () => {
  test("dispatch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dispatch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dispatch me the calendar invite for my meeting")).toEqual({});
  });

  test("dispatch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("dispatch me a text")).toBeUndefined();
    expect(calendarInviteRequest("dispatch me a calendar event")).toBeUndefined();
  });
});
