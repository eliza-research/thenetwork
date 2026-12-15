import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest zap me a", () => {
  test("zap me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("zap me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("zap me the calendar invite for my meeting")).toEqual({});
  });

  test("zap me something else is not an invite ask", () => {
    expect(calendarInviteRequest("zap me a text")).toBeUndefined();
    expect(calendarInviteRequest("zap me a calendar event")).toBeUndefined();
  });
});
