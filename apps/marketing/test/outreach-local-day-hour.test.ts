import { describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import type { UnifiedFunnelEvent } from "../../../packages/sim/src/unifiedWorld.ts";
import { MarketingAnalyticsRuntime, toCityLocalDayHour } from "../src/analytics-bridge.ts";
import { isSupportedCity } from "../src/cities.ts";
import { MemoryMarketingStore } from "../src/store.ts";

// 2026-12-07 is a Monday; 2026-12-06 is a Sunday.
const MON_19H_EST = Date.parse("2026-12-08T00:00:00Z"); // Mon 19:00 America/New_York
const MON_19H_PST = Date.parse("2026-12-08T03:00:00Z"); // Mon 19:00 America/Los_Angeles
const SUN_22H30_EST = Date.parse("2026-12-07T03:30:00Z"); // Sun 22:30 America/New_York
const MON_19H_AUSTIN = Date.parse("2026-12-08T01:00:00Z"); // Mon 19:00 America/Chicago

describe("toCityLocalDayHour", () => {
  it("reads the city's local day and hour, Sun=0", () => {
    expect(toCityLocalDayHour(MON_19H_EST, "nyc")).toEqual({ dayOfWeek: 1, hour: 19 });
    expect(toCityLocalDayHour(MON_19H_PST, "sf")).toEqual({ dayOfWeek: 1, hour: 19 });
    expect(toCityLocalDayHour(SUN_22H30_EST, "nyc")).toEqual({ dayOfWeek: 0, hour: 22 });
  });

  it("reads a Marketing-only city from the Marketing registry, not UTC", () => {
    expect(isSupportedCity("austin")).toBe(true);
    expect(toCityLocalDayHour(MON_19H_AUSTIN, "austin")).toEqual({ dayOfWeek: 1, hour: 19 });
  });

  it("falls back to UTC for an unknown city", () => {
    expect(toCityLocalDayHour(MON_19H_EST, "nowhere")).toEqual({ dayOfWeek: 2, hour: 0 });
  });
});

describe("ingestSimFunnelEvent outreach heatmap", () => {
  it("buckets outreach in the city's local day/hour, not UTC", async () => {
    const clock = new SimClock(Date.parse("2026-12-08T00:00:00Z"));
    const store = new MemoryMarketingStore({ clock });
    const analytics = new MarketingAnalyticsRuntime({ store, clock });
    const base: Omit<UnifiedFunnelEvent, "seq" | "ts" | "city"> = {
      stage: "outreach_sent",
      app: "ntwrk",
      armId: "organic_referral",
      platform: "email",
      desireLane: "friends_belonging",
      isAdultVerified: true,
    };
    analytics.ingestSimFunnelEvent({ ...base, seq: 1, ts: MON_19H_EST, city: "nyc" });
    analytics.ingestSimFunnelEvent({ ...base, seq: 2, ts: MON_19H_PST, city: "sf" });
    const heatmap = await analytics.getHeatmap();
    const cell = (dow: number, hour: number) =>
      heatmap.cells.find((c) => c.dayOfWeek === dow && c.hour === hour)!;
    expect(heatmap.totalSent).toBe(2);
    expect(cell(1, 19).sent).toBe(2);
    expect(cell(2, 0).sent).toBe(0);
    expect(cell(2, 3).sent).toBe(0);
  });
});
