import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest root me a", () => {
  test("root me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("root me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("root me the calendar invite for my meeting")).toEqual({});
  });

  test("root me something else is not an invite ask", () => {
    expect(calendarInviteRequest("root me a text")).toBeUndefined();
    expect(calendarInviteRequest("root me a calendar event")).toBeUndefined();
  });
});
