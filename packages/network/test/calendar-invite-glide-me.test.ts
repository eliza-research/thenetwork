import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest glide me a", () => {
  test("glide me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("glide me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("glide me the calendar invite for my meeting")).toEqual({});
  });

  test("glide me something else is not an invite ask", () => {
    expect(calendarInviteRequest("glide me a text")).toBeUndefined();
    expect(calendarInviteRequest("glide me a calendar event")).toBeUndefined();
  });
});
