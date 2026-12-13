import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { DailyRollupRow } from "../src/analytics/types.ts";

describe("analytics duplicate rollup ingest", () => {
  test("the same rollup row ingested twice counts its actors once", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(Date.UTC(2026, 11, 6, 15)) });
    const row: DailyRollupRow = {
      day: "2026-12-01",
      appId: "slop",
      city: "nyc",
      desireLane: null,
      channel: null,
      campaignId: null,
      ageBand: "18+",
      stage: "site_visit",
      eventCount: 12,
      uniqueActors: 10,
      medianTtfvMs: null,
    };
    engine.ingestRollups([row]);
    engine.ingestRollups([{ ...row }]);
    const funnel = engine.computeFunnel();
    expect(funnel.steps.find((s) => s.stage === "site_visit")?.count).toBe(10);
    expect(funnel.totalActors).toBe(10);
  });
});
