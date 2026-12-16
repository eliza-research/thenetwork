import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest steer me a", () => {
  test("steer me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("steer me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("steer me the calendar invite for my meeting")).toEqual({});
  });

  test("steer me something else is not an invite ask", () => {
    expect(calendarInviteRequest("steer me a text")).toBeUndefined();
    expect(calendarInviteRequest("steer me a calendar event")).toBeUndefined();
  });
});
