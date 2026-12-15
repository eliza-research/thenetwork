import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest fix up a", () => {
  test("fix up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fix up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fix up the calendar invite for my meeting")).toEqual({});
  });

  test("fix up something else is not an invite ask", () => {
    expect(calendarInviteRequest("fix up a text")).toBeUndefined();
    expect(calendarInviteRequest("fix up a calendar event")).toBeUndefined();
  });
});
