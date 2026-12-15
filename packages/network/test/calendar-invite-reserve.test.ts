import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest reserve a", () => {
  test("reserve a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("reserve a calendar invite")).toEqual({});
    expect(calendarInviteRequest("reserve the calendar invite for my meeting")).toEqual({});
  });

  test("reserve something else is not an invite ask", () => {
    expect(calendarInviteRequest("reserve a text")).toBeUndefined();
    expect(calendarInviteRequest("reserve a calendar event")).toBeUndefined();
  });
});
