import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest hex me a", () => {
  test("hex me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hex me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hex me the calendar invite for my meeting")).toEqual({});
  });

  test("hex me something else is not an invite ask", () => {
    expect(calendarInviteRequest("hex me a text")).toBeUndefined();
    expect(calendarInviteRequest("hex me a calendar event")).toBeUndefined();
  });
});
