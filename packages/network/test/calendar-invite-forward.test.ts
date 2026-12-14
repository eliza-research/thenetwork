import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest forward", () => {
  test("forward me asks for the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("forward me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("forward me the calendar invite for my meeting")).toEqual({});
  });

  test("forwarding with a named person or a refusal is not the bare ask", () => {
    expect(calendarInviteRequest("forward me a calendar invite with Sam")).toBeUndefined();
    expect(calendarInviteRequest("don't forward me a calendar invite")).toBeUndefined();
  });
});
