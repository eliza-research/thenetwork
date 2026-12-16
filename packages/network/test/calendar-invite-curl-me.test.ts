import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest curl me a", () => {
  test("curl me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("curl me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("curl me the calendar invite for my meeting")).toEqual({});
  });

  test("curl me something else is not an invite ask", () => {
    expect(calendarInviteRequest("curl me a text")).toBeUndefined();
    expect(calendarInviteRequest("curl me a calendar event")).toBeUndefined();
  });
});
