import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest generate me a", () => {
  test("generate me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("generate me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("generate me the calendar invite for my meeting")).toEqual({});
  });

  test("generate me something else is not an invite ask", () => {
    expect(calendarInviteRequest("generate me a text")).toBeUndefined();
    expect(calendarInviteRequest("generate me a calendar event")).toBeUndefined();
  });
});
