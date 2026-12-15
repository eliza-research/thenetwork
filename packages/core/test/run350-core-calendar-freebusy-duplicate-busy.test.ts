import { describe, expect, test } from "vitest";
import { readCalendarFreeBusy } from "../src/calendar-free-busy.ts";

describe("core-calendar-freebusy-duplicate-busy", () => {
  test("core-calendar-freebusy-duplicate-busy", () => {
    { const scope = { app: "ntwrk", memberId: "m1", purpose: "network-scheduling-free-busy-v1" as never, now: 1000 }; const grant = { app: "ntwrk", memberId: "m1", purpose: "network-scheduling-free-busy-v1" as never, provider: "google_calendar" as never, connectionId: "c1", active: true, grantedAt: 0, expiresAt: 10000 }; const busy = [{ start: 100, end: 200 }, { start: 100, end: 200 }, { start: 300, end: 400 }]; const ev = readCalendarFreeBusy(scope, true, true, () => ({ grant, observation: { app: "ntwrk", memberId: "m1", purpose: "network-scheduling-free-busy-v1", provider: "google_calendar", connectionId: "c1", observedAt: 900, coverage: { start: 0, end: 10000 }, busy } })); expect(ev?.busy).toEqual([{ start: 100, end: 200 }, { start: 300, end: 400 }]); }
    { const scope = { app: "ntwrk", memberId: "m1", purpose: "network-scheduling-free-busy-v1" as never, now: 1000 }; const grant = { app: "ntwrk", memberId: "m1", purpose: "network-scheduling-free-busy-v1" as never, provider: "google_calendar" as never, connectionId: "c1", active: true, grantedAt: 0, expiresAt: 10000 }; const ev = readCalendarFreeBusy(scope, true, true, () => ({ grant, observation: { app: "ntwrk", memberId: "m1", purpose: "network-scheduling-free-busy-v1", provider: "google_calendar", connectionId: "c1", observedAt: 900, coverage: { start: 0, end: 10000 }, busy: [{ start: 100, end: 200 }] } })); expect(ev?.busy).toEqual([{ start: 100, end: 200 }]); }
  });
});
