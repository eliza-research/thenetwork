import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest shepherd me a", () => {
  test("shepherd me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shepherd me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shepherd me the calendar invite for my meeting")).toEqual({});
  });

  test("shepherd me something else is not an invite ask", () => {
    expect(calendarInviteRequest("shepherd me a text")).toBeUndefined();
    expect(calendarInviteRequest("shepherd me a calendar event")).toBeUndefined();
  });
});
