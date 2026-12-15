import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest relay me a", () => {
  test("relay me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("relay me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("relay me the calendar invite for my meeting")).toEqual({});
  });

  test("relay me something else is not an invite ask", () => {
    expect(calendarInviteRequest("relay me a text")).toBeUndefined();
    expect(calendarInviteRequest("relay me a calendar event")).toBeUndefined();
  });
});
