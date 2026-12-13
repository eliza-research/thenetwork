import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { OutreachTelemetryRecord } from "../src/analytics/types.ts";

describe("heatmap NaN day/hour", () => {
  test("malformed records are skipped, valid ones counted", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(Date.UTC(2026, 0, 15)) });
    const base: OutreachTelemetryRecord = {
      occurredAt: Date.UTC(2026, 0, 14),
      appId: "slop",
      city: "nyc",
      channel: "sms",
      localDayOfWeek: 3,
      localHour: 10,
      sent: 2,
      delivered: 2,
      clicked: 0,
      replied: 0,
      converted: 0,
      stopped: 0,
      bounced: 0,
      rateLimited429: 0,
    };
    engine.ingestOutreach([{ ...base, localDayOfWeek: NaN }, { ...base, localHour: NaN }, base]);
    const heatmap = engine.computeOutreachHeatmap();
    const cell = heatmap.cells.find(c => c.dayOfWeek === 3 && c.hour === 10);
    expect(cell?.sent).toBe(2);
  });
});
