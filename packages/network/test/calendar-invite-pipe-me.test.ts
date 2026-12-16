import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pipe me a", () => {
  test("pipe me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pipe me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pipe me the calendar invite for my meeting")).toEqual({});
  });

  test("pipe me something else is not an invite ask", () => {
    expect(calendarInviteRequest("pipe me a text")).toBeUndefined();
    expect(calendarInviteRequest("pipe me a calendar event")).toBeUndefined();
  });
});
