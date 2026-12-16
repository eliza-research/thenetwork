import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest find me a", () => {
  test("find me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("find me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("find me the calendar invite for my meeting")).toEqual({});
  });

  test("find me something else is not an invite ask", () => {
    expect(calendarInviteRequest("find me a text")).toBeUndefined();
    expect(calendarInviteRequest("find me a calendar event")).toBeUndefined();
  });
});
