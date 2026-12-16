import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest wheel me a", () => {
  test("wheel me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wheel me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wheel me the calendar invite for my meeting")).toEqual({});
  });

  test("wheel me something else is not an invite ask", () => {
    expect(calendarInviteRequest("wheel me a text")).toBeUndefined();
    expect(calendarInviteRequest("wheel me a calendar event")).toBeUndefined();
  });
});
