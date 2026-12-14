import { describe, expect, test } from "vitest";
import { readCalendarFreeBusy } from "../src/calendar-free-busy.ts";
import { calendarSchedulingPurpose, calendarSource } from "../src/generated/calendarFreeBusy.ts";

describe("core-calendar-blank-scope", () => {
  test("core-calendar-blank-scope", () => {
    const now = 1000000000000; const scope = { app: "", memberId: "", purpose: calendarSchedulingPurpose, now } as never; const authority = () => ({ grant: { app: "", memberId: "", purpose: calendarSchedulingPurpose, provider: calendarSource, connectionId: "conn-1", active: true, grantedAt: now - 1000, expiresAt: now + 3600000 }, observation: { app: "", memberId: "", purpose: calendarSchedulingPurpose, provider: calendarSource, connectionId: "conn-1", observedAt: now, coverage: { start: now, end: now + 3600000 }, busy: [] } }) as never; expect(readCalendarFreeBusy(scope, true, true, authority)).toBeUndefined();
    const good = { ...scope, app: "friends", memberId: "mem-1" } as never; const goodAuthority = () => { const a = authority() as never as { grant: Record<string, unknown>; observation: Record<string, unknown> }; a.grant.app = "friends"; a.grant.memberId = "mem-1"; a.observation.app = "friends"; a.observation.memberId = "mem-1"; return a as never; }; expect(readCalendarFreeBusy(good, true, true, goodAuthority)?.busy).toEqual([]);
  });
});
