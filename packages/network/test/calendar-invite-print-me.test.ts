import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest print me a", () => {
  test("print me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("print me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("print me the calendar invite for my meeting")).toEqual({});
  });

  test("print me something else is not an invite ask", () => {
    expect(calendarInviteRequest("print me a text")).toBeUndefined();
    expect(calendarInviteRequest("print me a calendar event")).toBeUndefined();
  });
});
