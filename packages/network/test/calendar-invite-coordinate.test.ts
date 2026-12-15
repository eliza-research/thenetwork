import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest coordinate a", () => {
  test("coordinate a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("coordinate a calendar invite")).toEqual({});
    expect(calendarInviteRequest("coordinate the calendar invite for my meeting")).toEqual({});
  });

  test("coordinate something else is not an invite ask", () => {
    expect(calendarInviteRequest("coordinate a text")).toBeUndefined();
    expect(calendarInviteRequest("coordinate a calendar event")).toBeUndefined();
  });
});
