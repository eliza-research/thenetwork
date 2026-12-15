import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pen me a", () => {
  test("pen me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pen me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pen me the calendar invite for my meeting")).toEqual({});
  });

  test("pen me something else is not an invite ask", () => {
    expect(calendarInviteRequest("pen me a text")).toBeUndefined();
    expect(calendarInviteRequest("pen me a calendar event")).toBeUndefined();
  });
});
