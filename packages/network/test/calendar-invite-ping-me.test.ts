import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest ping me a", () => {
  test("ping me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ping me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ping me the calendar invite for my meeting")).toEqual({});
  });

  test("ping me something else is not an invite ask", () => {
    expect(calendarInviteRequest("ping me a text")).toBeUndefined();
    expect(calendarInviteRequest("ping me a calendar event")).toBeUndefined();
  });
});
