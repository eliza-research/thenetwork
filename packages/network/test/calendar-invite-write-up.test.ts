import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest write up a", () => {
  test("write up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("write up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("write up the calendar invite for my meeting")).toEqual({});
  });

  test("write up something else is not an invite ask", () => {
    expect(calendarInviteRequest("write up a text")).toBeUndefined();
    expect(calendarInviteRequest("write up a calendar event")).toBeUndefined();
  });
});
