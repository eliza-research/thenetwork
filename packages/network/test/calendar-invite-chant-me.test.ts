import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest chant me a", () => {
  test("chant me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("chant me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("chant me the calendar invite for my meeting")).toEqual({});
  });

  test("chant me something else is not an invite ask", () => {
    expect(calendarInviteRequest("chant me a text")).toBeUndefined();
    expect(calendarInviteRequest("chant me a calendar event")).toBeUndefined();
  });
});
