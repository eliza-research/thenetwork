import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pop me a", () => {
  test("pop me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pop me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pop me the calendar invite for my meeting")).toEqual({});
  });

  test("pop me something else is not an invite ask", () => {
    expect(calendarInviteRequest("pop me a text")).toBeUndefined();
    expect(calendarInviteRequest("pop me a calendar event")).toBeUndefined();
  });
});
