import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lie me a", () => {
  test("lie me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lie me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lie me the calendar invite for my meeting")).toEqual({});
  });

  test("lie me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lie me a text")).toBeUndefined();
    expect(calendarInviteRequest("lie me a calendar event")).toBeUndefined();
  });
});
