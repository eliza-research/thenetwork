import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dig up a", () => {
  test("dig up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dig up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dig up the calendar invite for my meeting")).toEqual({});
  });

  test("dig up something else is not an invite ask", () => {
    expect(calendarInviteRequest("dig up a text")).toBeUndefined();
    expect(calendarInviteRequest("dig up a calendar event")).toBeUndefined();
  });
});
