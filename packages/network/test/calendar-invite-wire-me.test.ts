import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest wire me a", () => {
  test("wire me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wire me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wire me the calendar invite for my meeting")).toEqual({});
  });

  test("wire me something else is not an invite ask", () => {
    expect(calendarInviteRequest("wire me a text")).toBeUndefined();
    expect(calendarInviteRequest("wire me a calendar event")).toBeUndefined();
  });
});
