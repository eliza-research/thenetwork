import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest fax me a", () => {
  test("fax me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fax me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fax me the calendar invite for my meeting")).toEqual({});
  });

  test("fax me something else is not an invite ask", () => {
    expect(calendarInviteRequest("fax me a text")).toBeUndefined();
    expect(calendarInviteRequest("fax me a calendar event")).toBeUndefined();
  });
});
