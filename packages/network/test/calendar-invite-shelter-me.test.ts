import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest shelter me a", () => {
  test("shelter me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shelter me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shelter me the calendar invite for my meeting")).toEqual({});
  });

  test("shelter me something else is not an invite ask", () => {
    expect(calendarInviteRequest("shelter me a text")).toBeUndefined();
    expect(calendarInviteRequest("shelter me a calendar event")).toBeUndefined();
  });
});
