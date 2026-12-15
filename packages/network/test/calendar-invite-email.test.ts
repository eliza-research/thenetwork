import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest email me", () => {
  test("email me gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("email me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("email me the calendar invite for my meeting")).toEqual({});
  });

  test("email me something else is not an invite ask", () => {
    expect(calendarInviteRequest("email me a line")).toBeUndefined();
    expect(calendarInviteRequest("email the calendar invite")).toBeUndefined();
  });
});
