import { describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import type { UnifiedFunnelEvent } from "../../../packages/sim/src/unifiedWorld.ts";
import { MarketingAnalyticsRuntime, toCityLocalDayHour } from "../src/analytics-bridge.ts";
import { isSupportedCity } from "../src/cities.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import { buildHeatmapGrid } from "../web/workspaces/GrowthAnalytics.tsx";

// 2026-12-07 is a Monday (Mon=0); 2026-12-06 is a Sunday (Sun=6).
const MON_19H_EST = Date.parse("2026-12-08T00:00:00Z"); // Mon 19:00 America/New_York
const MON_19H_PST = Date.parse("2026-12-08T03:00:00Z"); // Mon 19:00 America/Los_Angeles
const SUN_22H30_EST = Date.parse("2026-12-07T03:30:00Z"); // Sun 22:30 America/New_York
const MON_19H_AUSTIN = Date.parse("2026-12-08T01:00:00Z"); // Mon 19:00 America/Chicago

describe("toCityLocalDayHour (Mon=0..Sun=6 via localParts)", () => {
  it("reads the city's local day and hour in Mon=0..Sun=6", () => {
    expect(toCityLocalDayHour(MON_19H_EST, "nyc")).toEqual({ dayOfWeek: 0, hour: 19 });
    expect(toCityLocalDayHour(MON_19H_PST, "sf")).toEqual({ dayOfWeek: 0, hour: 19 });
    expect(toCityLocalDayHour(SUN_22H30_EST, "nyc")).toEqual({ dayOfWeek: 6, hour: 22 });
  });

  it("reads a Marketing-only city from the Marketing registry, not UTC", () => {
    expect(isSupportedCity("austin")).toBe(true);
    expect(toCityLocalDayHour(MON_19H_AUSTIN, "austin")).toEqual({ dayOfWeek: 0, hour: 19 });
  });

  it("falls back to UTC in Mon=0..Sun=6 for an unknown city", () => {
    // 2026-12-08T00:00:00Z is Tuesday 00:00 UTC -> dayOfWeek 1 (Tue) in Mon=0..Sun=6.
    expect(toCityLocalDayHour(MON_19H_EST, "nowhere")).toEqual({ dayOfWeek: 1, hour: 0 });
  });
});

describe("ingestSimFunnelEvent outreach heatmap and GrowthAnalytics grid", () => {
  it("buckets outreach in the city's local Mon=0 day/hour and maps directly to HeatmapGrid rows", async () => {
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
    analytics.ingestSimFunnelEvent({ ...base, seq: 3, ts: SUN_22H30_EST, city: "nyc" });
    const heatmap = await analytics.getHeatmap();
    const cell = (dow: number, hour: number) =>
      heatmap.cells.find((c) => c.dayOfWeek === dow && c.hour === hour)!;

    expect(heatmap.totalSent).toBe(3);
    expect(cell(0, 19).sent).toBe(2); // Mon 19:00 local (nyc + sf)
    expect(cell(6, 22).sent).toBe(1); // Sun 22:00 local (nyc)
    // Old UTC buckets remain empty.
    expect(cell(1, 0).sent).toBe(0);
    expect(cell(1, 3).sent).toBe(0);

    // HeatmapGrid renders row 0 = Mon .. row 6 = Sun.
    const grid = buildHeatmapGrid(heatmap.cells.map((c) => ({ dayOfWeek: c.dayOfWeek, hour: c.hour, value: c.sent })));
    expect(grid[0]![19]).toBe(2); // Mon row, 19:00
    expect(grid[6]![22]).toBe(1); // Sun row, 22:00
    expect(grid[1]![0]).toBe(0);
  });
});
