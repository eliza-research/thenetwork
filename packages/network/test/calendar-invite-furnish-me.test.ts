import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest furnish me a", () => {
  test("furnish me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("furnish me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("furnish me the calendar invite for my meeting")).toEqual({});
  });

  test("furnish me something else is not an invite ask", () => {
    expect(calendarInviteRequest("furnish me a text")).toBeUndefined();
    expect(calendarInviteRequest("furnish me a calendar event")).toBeUndefined();
  });
});
