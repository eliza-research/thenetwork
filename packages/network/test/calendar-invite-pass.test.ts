import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest pass", () => {
  test("pass me asks for the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pass me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pass me the calendar invite for my meeting")).toEqual({});
  });

  test("passing with a named person or a refusal is not the bare ask", () => {
    expect(calendarInviteRequest("pass me a calendar invite with Sam")).toBeUndefined();
    expect(calendarInviteRequest("don't pass me a calendar invite")).toBeUndefined();
  });
});
