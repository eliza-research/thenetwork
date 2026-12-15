import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest write me a", () => {
  test("write me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("write me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("write me the calendar invite for my meeting")).toEqual({});
  });

  test("write me something else is not an invite ask", () => {
    expect(calendarInviteRequest("write me a text")).toBeUndefined();
    expect(calendarInviteRequest("write me a calendar event")).toBeUndefined();
  });
});
