import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendar invite get me", () => {
  test("the get-me and would-love forms ask like send-me and would-like", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("get me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("get me the calendar invite please")).toEqual({});
    expect(calendarInviteRequest("I'd like a calendar invite")).toEqual({});
    expect(calendarInviteRequest("I'd love a calendar invite")).toEqual({});
    expect(calendarInviteRequest("I would love a calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("get me a calendar invite on 2026-12-20 at 18:30"))
      .toEqual({ localStart: "2026-12-20 18:30" });
  });

  test("a third person or a question still does not ask for one", () => {
    expect(calendarInviteRequest("get him a calendar invite")).toBeUndefined();
    expect(calendarInviteRequest("can you send me a calendar invite?")).toBeUndefined();
    expect(calendarInviteRequest("don't get me a calendar invite")).toBeUndefined();
  });
});
