import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest whirl me a", () => {
  test("whirl me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whirl me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whirl me the calendar invite for my meeting")).toEqual({});
  });

  test("whirl me something else is not an invite ask", () => {
    expect(calendarInviteRequest("whirl me a text")).toBeUndefined();
    expect(calendarInviteRequest("whirl me a calendar event")).toBeUndefined();
  });
});
