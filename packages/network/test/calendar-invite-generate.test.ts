import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest generate a", () => {
  test("generate a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("generate a calendar invite")).toEqual({});
    expect(calendarInviteRequest("generate the calendar invite for my meeting")).toEqual({});
  });

  test("generate something else is not an invite ask", () => {
    expect(calendarInviteRequest("generate a text")).toBeUndefined();
    expect(calendarInviteRequest("generate a calendar event")).toBeUndefined();
  });
});
