import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest assemble a", () => {
  test("assemble a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("assemble a calendar invite")).toEqual({});
    expect(calendarInviteRequest("assemble the calendar invite for my meeting")).toEqual({});
  });

  test("assemble something else is not an invite ask", () => {
    expect(calendarInviteRequest("assemble a text")).toBeUndefined();
    expect(calendarInviteRequest("assemble a calendar event")).toBeUndefined();
  });
});
