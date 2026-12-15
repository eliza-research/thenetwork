import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest page me a", () => {
  test("page me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("page me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("page me the calendar invite for my meeting")).toEqual({});
  });

  test("page me something else is not an invite ask", () => {
    expect(calendarInviteRequest("page me a text")).toBeUndefined();
    expect(calendarInviteRequest("page me a calendar event")).toBeUndefined();
  });
});
