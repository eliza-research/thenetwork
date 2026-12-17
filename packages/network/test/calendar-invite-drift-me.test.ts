import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest drift me a", () => {
  test("drift me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drift me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drift me the calendar invite for my meeting")).toEqual({});
  });

  test("drift me something else is not an invite ask", () => {
    expect(calendarInviteRequest("drift me a text")).toBeUndefined();
    expect(calendarInviteRequest("drift me a calendar event")).toBeUndefined();
  });
});
