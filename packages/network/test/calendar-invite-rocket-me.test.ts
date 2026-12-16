import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest rocket me a", () => {
  test("rocket me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rocket me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rocket me the calendar invite for my meeting")).toEqual({});
  });

  test("rocket me something else is not an invite ask", () => {
    expect(calendarInviteRequest("rocket me a text")).toBeUndefined();
    expect(calendarInviteRequest("rocket me a calendar event")).toBeUndefined();
  });
});
