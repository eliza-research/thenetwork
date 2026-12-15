import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest lob me a", () => {
  test("lob me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lob me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lob me the calendar invite for my meeting")).toEqual({});
  });

  test("lob me something else is not an invite ask", () => {
    expect(calendarInviteRequest("lob me a text")).toBeUndefined();
    expect(calendarInviteRequest("lob me a calendar event")).toBeUndefined();
  });
});
