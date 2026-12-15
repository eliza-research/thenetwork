import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest provide me a", () => {
  test("provide me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("provide me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("provide me the calendar invite for my meeting")).toEqual({});
  });

  test("provide me something else is not an invite ask", () => {
    expect(calendarInviteRequest("provide me a text")).toBeUndefined();
    expect(calendarInviteRequest("provide me a calendar event")).toBeUndefined();
  });
});
