import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest date", () => {
  test("an impossible date is not a meeting selector", () => {
    expect(calendarInviteRequest("calendar invite on 2026-02-30 at 10:00")).toBeUndefined();
    expect(calendarInviteRequest("calendar invite on 2026-13-01 at 10:00")).toBeUndefined();
    expect(calendarInviteRequest("calendar invite on 2026-04-31 at 10:00")).toBeUndefined();
  });
  test("a real date still parses", () => {
    expect(calendarInviteRequest("calendar invite on 2026-02-28 at 10:00")).toEqual({ localStart: "2026-02-28 10:00" });
    expect(calendarInviteRequest("calendar invite")).toEqual({});
  });
});
