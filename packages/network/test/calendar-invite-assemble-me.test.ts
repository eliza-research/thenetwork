import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest assemble me a", () => {
  test("assemble me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("assemble me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("assemble me the calendar invite for my meeting")).toEqual({});
  });

  test("assemble me something else is not an invite ask", () => {
    expect(calendarInviteRequest("assemble me a text")).toBeUndefined();
    expect(calendarInviteRequest("assemble me a calendar event")).toBeUndefined();
  });
});
