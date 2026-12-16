import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest drag me a", () => {
  test("drag me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drag me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drag me the calendar invite for my meeting")).toEqual({});
  });

  test("drag me something else is not an invite ask", () => {
    expect(calendarInviteRequest("drag me a text")).toBeUndefined();
    expect(calendarInviteRequest("drag me a calendar event")).toBeUndefined();
  });
});
