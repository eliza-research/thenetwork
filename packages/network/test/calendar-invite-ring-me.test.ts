import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest ring me a", () => {
  test("ring me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ring me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ring me the calendar invite for my meeting")).toEqual({});
  });

  test("ring me something else is not an invite ask", () => {
    expect(calendarInviteRequest("ring me a text")).toBeUndefined();
    expect(calendarInviteRequest("ring me a calendar event")).toBeUndefined();
  });
});
