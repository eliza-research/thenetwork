import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest collect me a", () => {
  test("collect me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("collect me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("collect me the calendar invite for my meeting")).toEqual({});
  });

  test("collect me something else is not an invite ask", () => {
    expect(calendarInviteRequest("collect me a text")).toBeUndefined();
    expect(calendarInviteRequest("collect me a calendar event")).toBeUndefined();
  });
});
