import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest punt me a", () => {
  test("punt me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("punt me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("punt me the calendar invite for my meeting")).toEqual({});
  });

  test("punt me something else is not an invite ask", () => {
    expect(calendarInviteRequest("punt me a text")).toBeUndefined();
    expect(calendarInviteRequest("punt me a calendar event")).toBeUndefined();
  });
});
