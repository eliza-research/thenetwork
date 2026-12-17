import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest hop me a", () => {
  test("hop me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hop me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hop me the calendar invite for my meeting")).toEqual({});
  });

  test("hop me something else is not an invite ask", () => {
    expect(calendarInviteRequest("hop me a text")).toBeUndefined();
    expect(calendarInviteRequest("hop me a calendar event")).toBeUndefined();
  });
});
