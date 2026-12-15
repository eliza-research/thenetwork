import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest bring me a", () => {
  test("bring me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bring me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bring me the calendar invite for my meeting")).toEqual({});
  });

  test("bring me something else is not an invite ask", () => {
    expect(calendarInviteRequest("bring me a text")).toBeUndefined();
    expect(calendarInviteRequest("bring me a calendar event")).toBeUndefined();
  });
});
