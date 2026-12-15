import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest chuck me a", () => {
  test("chuck me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("chuck me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("chuck me the calendar invite for my meeting")).toEqual({});
  });

  test("chuck me something else is not an invite ask", () => {
    expect(calendarInviteRequest("chuck me a text")).toBeUndefined();
    expect(calendarInviteRequest("chuck me a calendar event")).toBeUndefined();
  });
});
