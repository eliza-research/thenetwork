import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest build me a", () => {
  test("build me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("build me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("build me the calendar invite for my meeting")).toEqual({});
  });

  test("build me something else is not an invite ask", () => {
    expect(calendarInviteRequest("build me a text")).toBeUndefined();
    expect(calendarInviteRequest("build me a calendar event")).toBeUndefined();
  });
});
