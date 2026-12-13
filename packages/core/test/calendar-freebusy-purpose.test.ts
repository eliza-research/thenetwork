import { describe, expect, test } from "vitest";
import { readCalendarFreeBusy } from "../src/calendar-free-busy.ts";
const now = 1_000_000;
const grant = { app: "ntwrk", memberId: "m1", purpose: "network-scheduling-free-busy-v1", provider: "google_calendar",
  connectionId: "conn-1", active: true, grantedAt: now - 1000, expiresAt: now + 3_600_000 } as never;
const observation = (purpose: string) => ({ app: "ntwrk", memberId: "m1", purpose, provider: "google_calendar",
  connectionId: "conn-1", observedAt: now - 1000, coverage: { start: now, end: now + 86_400_000 },
  busy: [{ start: now + 20_000, end: now + 30_000 }, { start: now + 10_000, end: now + 15_000 }, { start: now + 20_000, end: now + 30_000 }] });
describe("calendar free/busy purpose binding", () => {
  test("a non-grant scope purpose is refused and busy blocks dedupe and sort", () => {
    const wrong = readCalendarFreeBusy({ app: "ntwrk", memberId: "m1", purpose: "other-purpose", now } as never, true, true,
      () => ({ grant, observation: observation("other-purpose") }));
    expect(wrong).toBeUndefined();
    const ok = readCalendarFreeBusy({ app: "ntwrk", memberId: "m1", purpose: "network-scheduling-free-busy-v1", now } as never, true, true,
      () => ({ grant, observation: observation("network-scheduling-free-busy-v1") }));
    expect(ok?.busy).toEqual([{ start: now + 10_000, end: now + 15_000 }, { start: now + 20_000, end: now + 30_000 }]);
  });
});
