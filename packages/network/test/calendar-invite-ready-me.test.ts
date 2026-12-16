import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest ready me a", () => {
  test("ready me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ready me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ready me the calendar invite for my meeting")).toEqual({});
  });

  test("ready me something else is not an invite ask", () => {
    expect(calendarInviteRequest("ready me a text")).toBeUndefined();
    expect(calendarInviteRequest("ready me a calendar event")).toBeUndefined();
  });
});
