import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest recline me a", () => {
  test("recline me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("recline me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("recline me the calendar invite for my meeting")).toEqual({});
  });

  test("recline me something else is not an invite ask", () => {
    expect(calendarInviteRequest("recline me a text")).toBeUndefined();
    expect(calendarInviteRequest("recline me a calendar event")).toBeUndefined();
  });
});
