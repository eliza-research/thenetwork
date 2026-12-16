import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest sweep me a", () => {
  test("sweep me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sweep me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sweep me the calendar invite for my meeting")).toEqual({});
  });

  test("sweep me something else is not an invite ask", () => {
    expect(calendarInviteRequest("sweep me a text")).toBeUndefined();
    expect(calendarInviteRequest("sweep me a calendar event")).toBeUndefined();
  });
});
