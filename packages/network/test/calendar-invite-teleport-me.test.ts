import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest teleport me a", () => {
  test("teleport me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("teleport me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("teleport me the calendar invite for my meeting")).toEqual({});
  });

  test("teleport me something else is not an invite ask", () => {
    expect(calendarInviteRequest("teleport me a text")).toBeUndefined();
    expect(calendarInviteRequest("teleport me a calendar event")).toBeUndefined();
  });
});
