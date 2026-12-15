import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest slide me a", () => {
  test("slide me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("slide me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("slide me the calendar invite for my meeting")).toEqual({});
  });

  test("slide me something else is not an invite ask", () => {
    expect(calendarInviteRequest("slide me a text")).toBeUndefined();
    expect(calendarInviteRequest("slide me a calendar event")).toBeUndefined();
  });
});
