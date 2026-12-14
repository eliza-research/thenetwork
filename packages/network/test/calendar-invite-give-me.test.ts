import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest give me", () => {
  test("give me asks for the invite like send me, dated form included", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("give me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("please give me the calendar invite on 2026-12-10 at 18:30")).toEqual({ localStart: "2026-12-10 18:30" });
  });

  test("a refusal or giving it to someone else does not ask for one", () => {
    expect(calendarInviteRequest("don't give me a calendar invite")).toBeUndefined();
    expect(calendarInviteRequest("give him a calendar invite")).toBeUndefined();
  });
});
