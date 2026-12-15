import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest schedule me a", () => {
  test("schedule me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("schedule me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("schedule me the calendar invite for my meeting")).toEqual({});
  });

  test("schedule me something else is not an invite ask", () => {
    expect(calendarInviteRequest("schedule me a text")).toBeUndefined();
    expect(calendarInviteRequest("schedule me a calendar event")).toBeUndefined();
  });
});
