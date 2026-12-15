import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest flick me a", () => {
  test("flick me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("flick me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("flick me the calendar invite for my meeting")).toEqual({});
  });

  test("flick me something else is not an invite ask", () => {
    expect(calendarInviteRequest("flick me a text")).toBeUndefined();
    expect(calendarInviteRequest("flick me a calendar event")).toBeUndefined();
  });
});
