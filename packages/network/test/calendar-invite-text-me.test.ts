import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest text me a", () => {
  test("text me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("text me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("text me the calendar invite for my meeting")).toEqual({});
  });

  test("text me something else is not an invite ask", () => {
    expect(calendarInviteRequest("text me a photo")).toBeUndefined();
    expect(calendarInviteRequest("text me a calendar event")).toBeUndefined();
  });
});
