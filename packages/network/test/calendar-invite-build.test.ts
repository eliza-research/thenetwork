import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest build a", () => {
  test("build a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("build a calendar invite")).toEqual({});
    expect(calendarInviteRequest("build the calendar invite for my meeting")).toEqual({});
  });

  test("build something else is not an invite ask", () => {
    expect(calendarInviteRequest("build a text")).toBeUndefined();
    expect(calendarInviteRequest("build a calendar event")).toBeUndefined();
  });
});
