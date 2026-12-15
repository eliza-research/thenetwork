import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest message me a", () => {
  test("message me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("message me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("message me the calendar invite for my meeting")).toEqual({});
  });

  test("message me something else is not an invite ask", () => {
    expect(calendarInviteRequest("message me a text")).toBeUndefined();
    expect(calendarInviteRequest("message me a calendar event")).toBeUndefined();
  });
});
