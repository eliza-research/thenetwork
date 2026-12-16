import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest hunker me a", () => {
  test("hunker me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hunker me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hunker me the calendar invite for my meeting")).toEqual({});
  });

  test("hunker me something else is not an invite ask", () => {
    expect(calendarInviteRequest("hunker me a text")).toBeUndefined();
    expect(calendarInviteRequest("hunker me a calendar event")).toBeUndefined();
  });
});
