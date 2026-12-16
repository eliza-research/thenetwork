import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dwell me a", () => {
  test("dwell me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dwell me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dwell me the calendar invite for my meeting")).toEqual({});
  });

  test("dwell me something else is not an invite ask", () => {
    expect(calendarInviteRequest("dwell me a text")).toBeUndefined();
    expect(calendarInviteRequest("dwell me a calendar event")).toBeUndefined();
  });
});
