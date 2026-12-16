import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest settle me a", () => {
  test("settle me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("settle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("settle me the calendar invite for my meeting")).toEqual({});
  });

  test("settle me something else is not an invite ask", () => {
    expect(calendarInviteRequest("settle me a text")).toBeUndefined();
    expect(calendarInviteRequest("settle me a calendar event")).toBeUndefined();
  });
});
