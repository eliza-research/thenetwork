import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest row me a", () => {
  test("row me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("row me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("row me the calendar invite for my meeting")).toEqual({});
  });

  test("row me something else is not an invite ask", () => {
    expect(calendarInviteRequest("row me a text")).toBeUndefined();
    expect(calendarInviteRequest("row me a calendar event")).toBeUndefined();
  });
});
