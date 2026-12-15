import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest provide a", () => {
  test("provide a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("provide a calendar invite")).toEqual({});
    expect(calendarInviteRequest("provide the calendar invite for my meeting")).toEqual({});
  });

  test("provide something else is not an invite ask", () => {
    expect(calendarInviteRequest("provide a text")).toBeUndefined();
    expect(calendarInviteRequest("provide a calendar event")).toBeUndefined();
  });
});
