import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest draft a", () => {
  test("draft a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("draft a calendar invite")).toEqual({});
    expect(calendarInviteRequest("draft the calendar invite for my meeting")).toEqual({});
  });

  test("draft something else is not an invite ask", () => {
    expect(calendarInviteRequest("draft a text")).toBeUndefined();
    expect(calendarInviteRequest("draft a calendar event")).toBeUndefined();
  });
});
