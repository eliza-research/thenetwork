import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest squat me a", () => {
  test("squat me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("squat me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("squat me the calendar invite for my meeting")).toEqual({});
  });

  test("squat me something else is not an invite ask", () => {
    expect(calendarInviteRequest("squat me a text")).toBeUndefined();
    expect(calendarInviteRequest("squat me a calendar event")).toBeUndefined();
  });
});
