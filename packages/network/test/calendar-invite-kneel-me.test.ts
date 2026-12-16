import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest kneel me a", () => {
  test("kneel me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("kneel me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("kneel me the calendar invite for my meeting")).toEqual({});
  });

  test("kneel me something else is not an invite ask", () => {
    expect(calendarInviteRequest("kneel me a text")).toBeUndefined();
    expect(calendarInviteRequest("kneel me a calendar event")).toBeUndefined();
  });
});
