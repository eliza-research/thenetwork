import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest give me", () => {
  test("give me gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("give me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("give me the calendar invite for my meeting")).toEqual({});
  });

  test("give me something else is not an invite ask", () => {
    expect(calendarInviteRequest("give me a line")).toBeUndefined();
    expect(calendarInviteRequest("give the calendar invite")).toBeUndefined();
  });
});
