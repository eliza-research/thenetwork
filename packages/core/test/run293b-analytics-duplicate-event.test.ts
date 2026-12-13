import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { FunnelEvent } from "../src/analytics/types.ts";

describe("analytics duplicate event ingest", () => {
  test("the same eventId ingested twice counts spend and visits once", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(Date.UTC(2026, 11, 6, 15)) });
    const event: FunnelEvent = {
      eventId: "evt-1",
      occurredAt: Date.UTC(2026, 11, 6, 14),
      appId: "slop",
      city: "nyc",
      stage: "site_visit",
      actorKey: "actor-1",
      channel: "sms",
      campaignId: "cmp-1",
      spendCents: 500,
    };
    engine.ingestEvents([event]);
    engine.ingestEvents([event, { ...event }]);
    const rows = engine.computeAttribution();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.spendCents).toBe(500);
    expect(rows[0]?.visits).toBe(1);
  });
});
