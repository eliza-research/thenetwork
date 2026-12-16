import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest construct me a", () => {
  test("construct me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("construct me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("construct me the calendar invite for my meeting")).toEqual({});
  });

  test("construct me something else is not an invite ask", () => {
    expect(calendarInviteRequest("construct me a text")).toBeUndefined();
    expect(calendarInviteRequest("construct me a calendar event")).toBeUndefined();
  });
});
