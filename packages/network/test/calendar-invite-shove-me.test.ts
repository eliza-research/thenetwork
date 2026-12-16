import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest shove me a", () => {
  test("shove me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shove me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shove me the calendar invite for my meeting")).toEqual({});
  });

  test("shove me something else is not an invite ask", () => {
    expect(calendarInviteRequest("shove me a text")).toBeUndefined();
    expect(calendarInviteRequest("shove me a calendar event")).toBeUndefined();
  });
});
