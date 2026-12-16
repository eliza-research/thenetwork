import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest shuttle me a", () => {
  test("shuttle me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shuttle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shuttle me the calendar invite for my meeting")).toEqual({});
  });

  test("shuttle me something else is not an invite ask", () => {
    expect(calendarInviteRequest("shuttle me a text")).toBeUndefined();
    expect(calendarInviteRequest("shuttle me a calendar event")).toBeUndefined();
  });
});
