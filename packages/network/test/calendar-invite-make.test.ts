import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest make a", () => {
  test("make a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("make a calendar invite")).toEqual({});
    expect(calendarInviteRequest("make the calendar invite for my meeting")).toEqual({});
  });

  test("make something else is not an invite ask", () => {
    expect(calendarInviteRequest("make a line")).toBeUndefined();
    expect(calendarInviteRequest("make a calendar event")).toBeUndefined();
  });
});
