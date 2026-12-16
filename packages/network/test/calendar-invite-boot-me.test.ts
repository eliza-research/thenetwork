import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest boot me a", () => {
  test("boot me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("boot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("boot me the calendar invite for my meeting")).toEqual({});
  });

  test("boot me something else is not an invite ask", () => {
    expect(calendarInviteRequest("boot me a text")).toBeUndefined();
    expect(calendarInviteRequest("boot me a calendar event")).toBeUndefined();
  });
});
