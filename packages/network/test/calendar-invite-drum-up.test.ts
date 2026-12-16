import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest drum up a", () => {
  test("drum up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drum up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drum up the calendar invite for my meeting")).toEqual({});
  });

  test("drum up something else is not an invite ask", () => {
    expect(calendarInviteRequest("drum up a text")).toBeUndefined();
    expect(calendarInviteRequest("drum up a calendar event")).toBeUndefined();
  });
});
