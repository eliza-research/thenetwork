import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest grab a", () => {
  test("grab a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("grab a calendar invite")).toEqual({});
    expect(calendarInviteRequest("grab the calendar invite for my meeting")).toEqual({});
  });

  test("grab something else is not an invite ask", () => {
    expect(calendarInviteRequest("grab a text")).toBeUndefined();
    expect(calendarInviteRequest("grab a calendar event")).toBeUndefined();
  });
});
