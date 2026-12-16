import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest install me a", () => {
  test("install me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("install me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("install me the calendar invite for my meeting")).toEqual({});
  });

  test("install me something else is not an invite ask", () => {
    expect(calendarInviteRequest("install me a text")).toBeUndefined();
    expect(calendarInviteRequest("install me a calendar event")).toBeUndefined();
  });
});
