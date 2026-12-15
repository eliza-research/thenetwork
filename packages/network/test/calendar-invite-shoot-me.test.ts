import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest shoot me a", () => {
  test("shoot me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shoot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shoot me the calendar invite for my meeting")).toEqual({});
  });

  test("shoot me something else is not an invite ask", () => {
    expect(calendarInviteRequest("shoot me a text")).toBeUndefined();
    expect(calendarInviteRequest("shoot me a calendar event")).toBeUndefined();
  });
});
