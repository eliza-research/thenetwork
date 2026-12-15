import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest create a", () => {
  test("create a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("create a calendar invite")).toEqual({});
    expect(calendarInviteRequest("create the calendar invite for my meeting")).toEqual({});
  });

  test("create something else is not an invite ask", () => {
    expect(calendarInviteRequest("create a line")).toBeUndefined();
    expect(calendarInviteRequest("create a calendar event")).toBeUndefined();
  });
});
