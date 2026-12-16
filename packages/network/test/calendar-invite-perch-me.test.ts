import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest perch me a", () => {
  test("perch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("perch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("perch me the calendar invite for my meeting")).toEqual({});
  });

  test("perch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("perch me a text")).toBeUndefined();
    expect(calendarInviteRequest("perch me a calendar event")).toBeUndefined();
  });
});
