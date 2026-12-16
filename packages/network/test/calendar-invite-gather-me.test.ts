import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest gather me a", () => {
  test("gather me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gather me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gather me the calendar invite for my meeting")).toEqual({});
  });

  test("gather me something else is not an invite ask", () => {
    expect(calendarInviteRequest("gather me a text")).toBeUndefined();
    expect(calendarInviteRequest("gather me a calendar event")).toBeUndefined();
  });
});
