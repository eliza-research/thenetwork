import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest get me a", () => {
  test("get me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("get me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("get me the calendar invite for my meeting")).toEqual({});
  });

  test("get me something else is not an invite ask", () => {
    expect(calendarInviteRequest("get me a text")).toBeUndefined();
    expect(calendarInviteRequest("get me a calendar event")).toBeUndefined();
  });
});
