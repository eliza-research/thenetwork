import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest jump me a", () => {
  test("jump me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jump me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jump me the calendar invite for my meeting")).toEqual({});
  });

  test("jump me something else is not an invite ask", () => {
    expect(calendarInviteRequest("jump me a text")).toBeUndefined();
    expect(calendarInviteRequest("jump me a calendar event")).toBeUndefined();
  });
});
