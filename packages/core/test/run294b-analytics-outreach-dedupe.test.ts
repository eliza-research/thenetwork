import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { OutreachTelemetryRecord } from "../src/analytics/types.ts";

describe("analytics duplicate outreach ingest", () => {
  test("the same outreach row ingested twice counts its sends once", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(Date.UTC(2026, 11, 6, 15)) });
    const row: OutreachTelemetryRecord = {
      occurredAt: Date.UTC(2026, 11, 6, 14),
      appId: "slop",
      city: "nyc",
      channel: "sms",
      campaignId: "cmp-1",
      localDayOfWeek: 0,
      localHour: 14,
      sent: 100,
      delivered: 90,
      clicked: 10,
      replied: 5,
      converted: 2,
      stopped: 3,
      bounced: 4,
      rateLimited429: 1,
    };
    engine.ingestOutreach([row]);
    engine.ingestOutreach([{ ...row }, { ...row, sent: 50 }]);
    expect(engine.computeOutreachHeatmap().totalSent).toBe(150);
  });
});
