import { describe, expect, it } from "vitest";
import {
  runMultiWeekExchangeLifecycle,
  runMultiWeekGigCofounderLifecycle,
} from "../src/realism/multiWeekLifecycles.ts";

describe("multiWeekLifecycles hardening", () => {
  it("never double-counts cofounder retained matches beyond trial sprints started", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const res = runMultiWeekGigCofounderLifecycle({ seed, weeks: 8, city: "nyc" });
      expect(res.cofounderMatchesRetained).toBeLessThanOrEqual(res.cofounderTrialSprintsStarted);
      expect(res.gigNoShows).toBeGreaterThanOrEqual(0);
    }
  });

  it("never re-counts already-expired exchange listings on subsequent days", () => {
    let sawExpiredClosed = false;
    for (let seed = 1; seed <= 40; seed++) {
      const res = runMultiWeekExchangeLifecycle({
        seed,
        days: 150,
        city: "nyc",
        startMs: Date.UTC(2026, 10, 2, 16, 0, 0),
      });
      expect(res.matchesCompleted + res.expiredClosed).toBeLessThanOrEqual(res.listingsCreated);
      expect(res.renewalsBlockedAtCap).toBeLessThanOrEqual(res.expiredClosed);
      if (res.expiredClosed > 0) sawExpiredClosed = true;
    }
    expect(sawExpiredClosed).toBe(true);
  });

  it("falls back safely on non-finite weeks, days, and startMs", () => {
    const gcNan = runMultiWeekGigCofounderLifecycle({
      seed: 7,
      weeks: Number.NaN,
      startMs: Number.NaN,
    });
    expect(gcNan.weeks).toBe(4);
    expect(gcNan.gigProbesSent).toBeGreaterThan(0);

    const gcInf = runMultiWeekGigCofounderLifecycle({
      seed: 7,
      weeks: Number.POSITIVE_INFINITY,
    });
    expect(gcInf.weeks).toBe(4);

    const exNan = runMultiWeekExchangeLifecycle({
      seed: 7,
      days: Number.NaN,
      startMs: Number.POSITIVE_INFINITY,
    });
    expect(exNan.days).toBe(45);
    expect(exNan.listingsCreated).toBeGreaterThan(0);
  });
});
