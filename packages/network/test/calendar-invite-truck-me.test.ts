import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest truck me a", () => {
  test("truck me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("truck me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("truck me the calendar invite for my meeting")).toEqual({});
  });

  test("truck me something else is not an invite ask", () => {
    expect(calendarInviteRequest("truck me a text")).toBeUndefined();
    expect(calendarInviteRequest("truck me a calendar event")).toBeUndefined();
  });
});
