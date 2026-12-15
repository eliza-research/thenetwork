import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest grab me a", () => {
  test("grab me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("grab me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("grab me the calendar invite for my meeting")).toEqual({});
  });

  test("grab me something else is not an invite ask", () => {
    expect(calendarInviteRequest("grab me a text")).toBeUndefined();
    expect(calendarInviteRequest("grab me a calendar event")).toBeUndefined();
  });
});
