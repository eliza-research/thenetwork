import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest mail me a", () => {
  test("mail me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("mail me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("mail me the calendar invite for my meeting")).toEqual({});
  });

  test("mail me something else is not an invite ask", () => {
    expect(calendarInviteRequest("mail me a text")).toBeUndefined();
    expect(calendarInviteRequest("mail me a calendar event")).toBeUndefined();
  });
});
