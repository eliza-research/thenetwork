import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest soar me a", () => {
  test("soar me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("soar me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("soar me the calendar invite for my meeting")).toEqual({});
  });

  test("soar me something else is not an invite ask", () => {
    expect(calendarInviteRequest("soar me a text")).toBeUndefined();
    expect(calendarInviteRequest("soar me a calendar event")).toBeUndefined();
  });
});
