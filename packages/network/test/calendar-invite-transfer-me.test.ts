import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest transfer me a", () => {
  test("transfer me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("transfer me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("transfer me the calendar invite for my meeting")).toEqual({});
  });

  test("transfer me something else is not an invite ask", () => {
    expect(calendarInviteRequest("transfer me a text")).toBeUndefined();
    expect(calendarInviteRequest("transfer me a calendar event")).toBeUndefined();
  });
});
