import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest enchant me a", () => {
  test("enchant me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("enchant me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("enchant me the calendar invite for my meeting")).toEqual({});
  });

  test("enchant me something else is not an invite ask", () => {
    expect(calendarInviteRequest("enchant me a text")).toBeUndefined();
    expect(calendarInviteRequest("enchant me a calendar event")).toBeUndefined();
  });
});
