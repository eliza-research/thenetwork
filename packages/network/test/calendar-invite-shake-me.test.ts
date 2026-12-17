import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest shake me a", () => {
  test("shake me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shake me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shake me the calendar invite for my meeting")).toEqual({});
  });

  test("shake me something else is not an invite ask", () => {
    expect(calendarInviteRequest("shake me a text")).toBeUndefined();
    expect(calendarInviteRequest("shake me a calendar event")).toBeUndefined();
  });
});
