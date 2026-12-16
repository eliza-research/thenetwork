import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest dream up a", () => {
  test("dream up a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dream up a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dream up the calendar invite for my meeting")).toEqual({});
  });

  test("dream up something else is not an invite ask", () => {
    expect(calendarInviteRequest("dream up a text")).toBeUndefined();
    expect(calendarInviteRequest("dream up a calendar event")).toBeUndefined();
  });
});
