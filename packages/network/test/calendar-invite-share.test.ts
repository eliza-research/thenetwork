import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest share", () => {
  test("share asks for the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("share a calendar invite")).toEqual({});
    expect(calendarInviteRequest("share the calendar invite for my meeting")).toEqual({});
  });

  test("sharing with a named person or a refusal is not the bare ask", () => {
    expect(calendarInviteRequest("share a calendar invite with Sam")).toBeUndefined();
    expect(calendarInviteRequest("don't share a calendar invite")).toBeUndefined();
  });
});
