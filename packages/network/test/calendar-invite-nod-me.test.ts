import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest nod me a", () => {
  test("nod me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("nod me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("nod me the calendar invite for my meeting")).toEqual({});
  });

  test("nod me something else is not an invite ask", () => {
    expect(calendarInviteRequest("nod me a text")).toBeUndefined();
    expect(calendarInviteRequest("nod me a calendar event")).toBeUndefined();
  });
});
