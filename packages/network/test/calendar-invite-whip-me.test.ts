import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest whip me a", () => {
  test("whip me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whip me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whip me the calendar invite for my meeting")).toEqual({});
  });

  test("whip me something else is not an invite ask", () => {
    expect(calendarInviteRequest("whip me a text")).toBeUndefined();
    expect(calendarInviteRequest("whip me a calendar event")).toBeUndefined();
  });
});
