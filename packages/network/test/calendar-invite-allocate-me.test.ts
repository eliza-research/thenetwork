import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest allocate me a", () => {
  test("allocate me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("allocate me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("allocate me the calendar invite for my meeting")).toEqual({});
  });

  test("allocate me something else is not an invite ask", () => {
    expect(calendarInviteRequest("allocate me a text")).toBeUndefined();
    expect(calendarInviteRequest("allocate me a calendar event")).toBeUndefined();
  });
});
