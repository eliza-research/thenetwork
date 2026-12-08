import { describe, expect, it } from "vitest";
import { MarketingAnalyticsRuntime } from "../src/analytics-bridge.ts";


describe("filtered time-series spend", () => {
  it("excludes commit spend from other cities", async () => {
    const fake = {
      cache: { get: async () => undefined, set: async () => undefined },
      clock: { now: () => Date.UTC(2026, 11, 2) },
      buildEngine: async () => ({
        engine: { slice: () => ({ rows: [] }) },
        commitEntries: [
          { campaignId: "c-nyc", adapterId: "a", amountCents: 300, occurredAt: Date.UTC(2026, 11, 1), city: "nyc", appId: "ntwrk" },
          { campaignId: "c-la", adapterId: "a", amountCents: 500, occurredAt: Date.UTC(2026, 11, 1), city: "la", appId: "ntwrk" },
        ],
      }),
    };
    const res = await (MarketingAnalyticsRuntime.prototype as any).getTimeSeries.call(fake, "day", { city: "nyc", appId: "ntwrk" });
    expect(res.series.spendCents).toEqual([
      { ts: Date.UTC(2026, 11, 1), label: "2026-12-01", value: 300 },
    ]);
  });
});
