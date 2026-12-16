import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest park me a", () => {
  test("park me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("park me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("park me the calendar invite for my meeting")).toEqual({});
  });

  test("park me something else is not an invite ask", () => {
    expect(calendarInviteRequest("park me a text")).toBeUndefined();
    expect(calendarInviteRequest("park me a calendar event")).toBeUndefined();
  });
});
