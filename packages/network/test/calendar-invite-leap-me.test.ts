import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest leap me a", () => {
  test("leap me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("leap me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("leap me the calendar invite for my meeting")).toEqual({});
  });

  test("leap me something else is not an invite ask", () => {
    expect(calendarInviteRequest("leap me a text")).toBeUndefined();
    expect(calendarInviteRequest("leap me a calendar event")).toBeUndefined();
  });
});
