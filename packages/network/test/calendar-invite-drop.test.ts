import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest drop me", () => {
  test("drop me gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drop me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("drop me the calendar invite for my meeting")).toEqual({});
  });

  test("dropping something else is not an invite ask", () => {
    expect(calendarInviteRequest("drop me a line")).toBeUndefined();
    expect(calendarInviteRequest("drop the calendar invite")).toBeUndefined();
  });
});
