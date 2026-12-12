import { describe, expect, it } from "vitest";
import { MarketingAnalyticsRuntime } from "../src/analytics-bridge.ts";

describe("filtered time-series spend", () => {
  it("excludes commit spend from other cities", async () => {
    const fake = {
      cache: {
        get: () => Promise.resolve(undefined),
        set: () => Promise.resolve(undefined),
      },
      clock: { now: () => Date.UTC(2026, 11, 2) },
      buildEngine: () => Promise.resolve({
        engine: { slice: () => ({ rows: [] }) },
        commitEntries: [
          { campaignId: "c-nyc", adapterId: "a", amountCents: 300, occurredAt: Date.UTC(2026, 11, 1), city: "nyc", appId: "ntwrk" },
          { campaignId: "c-la", adapterId: "a", amountCents: 500, occurredAt: Date.UTC(2026, 11, 1), city: "la", appId: "ntwrk" },
        ],
      }),
    };
    // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked via .call(fake) below
    const getTimeSeries = MarketingAnalyticsRuntime.prototype.getTimeSeries as unknown as (
      this: typeof fake,
      granularity: string,
      filter: { city: string; appId: string },
    ) => Promise<{ series: { spendCents: Array<{ ts: number; label: string; value: number }> } }>;
    const res = await getTimeSeries.call(fake, "day", { city: "nyc", appId: "ntwrk" });
    expect(res.series.spendCents).toEqual([
      { ts: Date.UTC(2026, 11, 1), label: "2026-12-01", value: 300 },
    ]);
  });
});
