import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pilot me a", () => {
  test("pilot me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pilot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pilot me the calendar invite for my meeting")).toEqual({});
  });

  test("pilot me something else is not an invite ask", () => {
    expect(calendarInviteRequest("pilot me a text")).toBeUndefined();
    expect(calendarInviteRequest("pilot me a calendar event")).toBeUndefined();
  });
});
