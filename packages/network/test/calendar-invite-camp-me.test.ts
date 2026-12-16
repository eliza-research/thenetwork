import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest camp me a", () => {
  test("camp me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("camp me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("camp me the calendar invite for my meeting")).toEqual({});
  });

  test("camp me something else is not an invite ask", () => {
    expect(calendarInviteRequest("camp me a text")).toBeUndefined();
    expect(calendarInviteRequest("camp me a calendar event")).toBeUndefined();
  });
});
