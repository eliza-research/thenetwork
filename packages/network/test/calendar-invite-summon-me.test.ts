import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest summon me a", () => {
  test("summon me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("summon me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("summon me the calendar invite for my meeting")).toEqual({});
  });

  test("summon me something else is not an invite ask", () => {
    expect(calendarInviteRequest("summon me a text")).toBeUndefined();
    expect(calendarInviteRequest("summon me a calendar event")).toBeUndefined();
  });
});
