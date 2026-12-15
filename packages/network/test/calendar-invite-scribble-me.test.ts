import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest scribble me a", () => {
  test("scribble me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scribble me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scribble me the calendar invite for my meeting")).toEqual({});
  });

  test("scribble me something else is not an invite ask", () => {
    expect(calendarInviteRequest("scribble me a text")).toBeUndefined();
    expect(calendarInviteRequest("scribble me a calendar event")).toBeUndefined();
  });
});
