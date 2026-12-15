import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest offer me a", () => {
  test("offer me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("offer me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("offer me the calendar invite for my meeting")).toEqual({});
  });

  test("offer me something else is not an invite ask", () => {
    expect(calendarInviteRequest("offer me a text")).toBeUndefined();
    expect(calendarInviteRequest("offer me a calendar event")).toBeUndefined();
  });
});
