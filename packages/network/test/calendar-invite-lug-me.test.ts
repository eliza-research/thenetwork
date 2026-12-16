import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lug me a", () => {
  test("lug me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lug me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lug me the calendar invite for my meeting")).toEqual({});
  });

  test("lug me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lug me a text")).toBeUndefined();
    expect(calendarInviteRequest("lug me a calendar event")).toBeUndefined();
  });
});
