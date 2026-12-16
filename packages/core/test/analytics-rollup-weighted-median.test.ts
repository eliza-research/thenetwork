import { describe, expect, test } from "vitest";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { DailyRollupRow } from "../src/analytics/types.ts";
import { DAY, SimClock } from "../src/clock.ts";

const START = Date.UTC(2026, 9, 5, 12, 0, 0);

function row(partial: Partial<DailyRollupRow>): DailyRollupRow {
  return {
    day: "2026-10-05",
    appId: "slop",
    city: "nyc",
    desireLane: "soulmate_dating",
    channel: "tiktok",
    campaignId: "cmp_tt",
    ageBand: "18+",
    stage: "signup_verified",
    eventCount: 1,
    uniqueActors: 1,
    medianTtfvMs: null,
    ...partial,
  };
}

describe("computeFunnel from rollups", () => {
  test("the stage median is weighted by the actors each daily median covers", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START + 45 * DAY) });
    engine.ingestRollups([
      row({ stage: "site_visit", eventCount: 100, uniqueActors: 100, medianTtfvMs: 12_000 }),
      // One slow actor on the first day, 99 fast actors on the second.
      row({ day: "2026-10-05", eventCount: 1, uniqueActors: 1, medianTtfvMs: 60_000 }),
      row({ day: "2026-10-06", eventCount: 99, uniqueActors: 99, medianTtfvMs: 10_000 }),
    ]);

    const funnel = engine.computeFunnel({ appId: "slop" });
    const signup = funnel.steps.find(step => step.stage === "signup_verified")!;
    expect(signup.count).toBe(100);
    // 99 of the 100 actors sit at the 10s median; the plain median of the two
    // daily medians would report 35s.
    expect(signup.medianTimeFromPrevMs).toBe(10_000);
  });
});
