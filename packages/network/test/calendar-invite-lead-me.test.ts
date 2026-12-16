import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lead me a", () => {
  test("lead me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lead me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lead me the calendar invite for my meeting")).toEqual({});
  });

  test("lead me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lead me a text")).toBeUndefined();
    expect(calendarInviteRequest("lead me a calendar event")).toBeUndefined();
  });
});
