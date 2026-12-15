import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest organize me a", () => {
  test("organize me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("organize me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("organize me the calendar invite for my meeting")).toEqual({});
  });

  test("organize me something else is not an invite ask", () => {
    expect(calendarInviteRequest("organize me a text")).toBeUndefined();
    expect(calendarInviteRequest("organize me a calendar event")).toBeUndefined();
  });
});
