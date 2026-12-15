import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest organize a", () => {
  test("organize a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("organize a calendar invite")).toEqual({});
    expect(calendarInviteRequest("organize the calendar invite for my meeting")).toEqual({});
  });

  test("organize something else is not an invite ask", () => {
    expect(calendarInviteRequest("organize a text")).toBeUndefined();
    expect(calendarInviteRequest("organize a calendar event")).toBeUndefined();
  });
});
