import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pen a", () => {
  test("pen a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pen a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pen the calendar invite for my meeting")).toEqual({});
  });

  test("pen something else is not an invite ask", () => {
    expect(calendarInviteRequest("pen a text")).toBeUndefined();
    expect(calendarInviteRequest("pen a calendar event")).toBeUndefined();
  });
});
