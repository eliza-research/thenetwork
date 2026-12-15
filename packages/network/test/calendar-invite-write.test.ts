import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest write a", () => {
  test("write a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("write a calendar invite")).toEqual({});
    expect(calendarInviteRequest("write the calendar invite for my meeting")).toEqual({});
  });

  test("write something else is not an invite ask", () => {
    expect(calendarInviteRequest("write a text")).toBeUndefined();
    expect(calendarInviteRequest("write a calendar event")).toBeUndefined();
  });
});
