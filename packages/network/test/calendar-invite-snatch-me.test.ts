import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest snatch me a", () => {
  test("snatch me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("snatch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("snatch me the calendar invite for my meeting")).toEqual({});
  });

  test("snatch me something else is not an invite ask", () => {
    expect(calendarInviteRequest("snatch me a text")).toBeUndefined();
    expect(calendarInviteRequest("snatch me a calendar event")).toBeUndefined();
  });
});
