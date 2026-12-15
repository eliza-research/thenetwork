import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest grant a", () => {
  test("grant a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("grant a calendar invite")).toEqual({});
    expect(calendarInviteRequest("grant the calendar invite for my meeting")).toEqual({});
  });

  test("grant something else is not an invite ask", () => {
    expect(calendarInviteRequest("grant a text")).toBeUndefined();
    expect(calendarInviteRequest("grant a calendar event")).toBeUndefined();
  });
});
