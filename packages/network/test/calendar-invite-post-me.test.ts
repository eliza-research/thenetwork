import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest post me a", () => {
  test("post me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("post me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("post me the calendar invite for my meeting")).toEqual({});
  });

  test("post me something else is not an invite ask", () => {
    expect(calendarInviteRequest("post me a text")).toBeUndefined();
    expect(calendarInviteRequest("post me a calendar event")).toBeUndefined();
  });
});
