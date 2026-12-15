import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest prepare a", () => {
  test("prepare a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prepare a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prepare the calendar invite for my meeting")).toEqual({});
  });

  test("prepare something else is not an invite ask", () => {
    expect(calendarInviteRequest("prepare a call")).toBeUndefined();
    expect(calendarInviteRequest("prepare a calendar event")).toBeUndefined();
  });
});
