import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest deploy me a", () => {
  test("deploy me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("deploy me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("deploy me the calendar invite for my meeting")).toEqual({});
  });

  test("deploy me something else is not an invite ask", () => {
    expect(calendarInviteRequest("deploy me a text")).toBeUndefined();
    expect(calendarInviteRequest("deploy me a calendar event")).toBeUndefined();
  });
});
