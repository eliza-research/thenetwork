import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lend me a", () => {
  test("lend me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lend me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lend me the calendar invite for my meeting")).toEqual({});
  });

  test("lend me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lend me a text")).toBeUndefined();
    expect(calendarInviteRequest("lend me a calendar event")).toBeUndefined();
  });
});
