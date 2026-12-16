import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest whisk me a", () => {
  test("whisk me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whisk me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whisk me the calendar invite for my meeting")).toEqual({});
  });

  test("whisk me something else is not an invite ask", () => {
    expect(calendarInviteRequest("whisk me a text")).toBeUndefined();
    expect(calendarInviteRequest("whisk me a calendar event")).toBeUndefined();
  });
});
