import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest sail me a", () => {
  test("sail me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sail me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sail me the calendar invite for my meeting")).toEqual({});
  });

  test("sail me something else is not an invite ask", () => {
    expect(calendarInviteRequest("sail me a text")).toBeUndefined();
    expect(calendarInviteRequest("sail me a calendar event")).toBeUndefined();
  });
});
