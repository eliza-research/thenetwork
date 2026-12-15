import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest alert me a", () => {
  test("alert me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("alert me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("alert me the calendar invite for my meeting")).toEqual({});
  });

  test("alert me something else is not an invite ask", () => {
    expect(calendarInviteRequest("alert me a text")).toBeUndefined();
    expect(calendarInviteRequest("alert me a calendar event")).toBeUndefined();
  });
});
